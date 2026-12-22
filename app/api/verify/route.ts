import { NextRequest, NextResponse } from 'next/server';
import { recordDigest, verifyDecisionBundle, type DecisionBundle } from '../../../lib/attestation';
import { readBoundedJson, BoundedBodyError } from '../../../lib/limited-json';
import { credentialParamInQuery } from '../../../lib/request-auth';
import { checkAnchor, type AnchorStatus } from '../../../lib/audit-chain';
import { serverStores } from '../../../lib/server-ledger';

export const runtime = 'nodejs';
const reply = (data: unknown, status = 200) => NextResponse.json(data, {
  status, headers: { 'Cache-Control': 'no-store' },
});

export async function POST(req: NextRequest) {
  const queryCredential = credentialParamInQuery(req.url);
  if (queryCredential) {
    return reply({ authentic: false, code: 'CREDENTIAL_IN_QUERY', error: 'Credentials must not be sent in the URL query string.' }, 400);
  }
  const secret = process.env.SPENDPROOF_AUDIT_SECRET;
  if (!secret || secret.length < 32) {
    return reply({ authentic: false, error: 'Decision verification is not configured.' }, 503);
  }

  let body: unknown;
  try {
    // Enforce the size of the actual incoming bytes, not only Content-Length.
    body = await readBoundedJson(req, 18_000);
  } catch(error) {
    const status=error instanceof BoundedBodyError?error.status:400;
    return reply({
      authentic:false,
      error:status===413?'Decision bundle exceeds the 18 KB limit.':'Malformed decision bundle JSON.',
    }, status);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return reply({ authentic: false, error: 'Expected a decision bundle.' }, 422);
  }
  const data = body as Record<string, unknown>;
  if (!Object.hasOwn(data, 'proposal') || !Object.hasOwn(data, 'policy') ||
      !Object.hasOwn(data, 'serv') || !Object.hasOwn(data, 'attestation')) {
    return reply({ authentic: false, error: 'Complete decision bundle required.' }, 422);
  }

  const verification = verifyDecisionBundle(secret, data as DecisionBundle);
  const policy=data.policy as {checks?:{id:string;detail:string;passed:boolean}[]}|null;
  const graphCheck=Array.isArray(policy?.checks)?policy.checks.find(c=>c?.id==='countertrace_gate'):undefined;
  const graphBound=graphCheck?graphCheck.passed===true && data.countertrace!==undefined && graphCheck.detail==='SHA-256 '+recordDigest(data.countertrace):data.countertrace===undefined;
  let auditChain:AnchorStatus;
  try { auditChain=await checkAnchor(secret,data.auditChain,recordDigest(data.attestation),serverStores().audit); }
  catch { return reply({authentic:false,code:'AUDIT_LOG_UNAVAILABLE',error:'The audit log could not be reached, so this decision was not verified.'},503); }
  // A bundle without a receipt still verifies by signature, and says so.
  const chainIntact=auditChain!=='mismatch'&&auditChain!=='missing-from-log';
  const authentic=verification.authentic && graphBound && chainIntact;
  return reply({
    ...verification,authentic,documentIntact:verification.documentIntact&&graphBound,auditChain,
    ...(graphCheck?{countertraceBound:graphBound}:{ }),
    assurance: authentic
      ? 'SpendProof signed this policy, reasoning assessment and purchase intent without any payment claim.'
      : !chainIntact ? 'The audit log no longer matches this decision: the receipt, or the log itself, was altered.'
      : 'Decision missing, modified, inconsistent or signed by another SpendProof server.',
    merchantVerified: false,
    paymentVerified: false,
  });
}
