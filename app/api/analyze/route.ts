import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { cents, validProposal, type Proposal } from '../../../lib/policy';
import { evaluateSignedPolicy, resolveOwnerCeilingCents } from '../../../lib/owner-policy';
import { requestServAssessment } from '../../../lib/serv-inference';
import { buildCountertraceCase, graphModelValid, requestCountertrace, requestCountertraceTwoGraph, GraphRequestError, type GraphReceipt } from '../../../lib/countertrace';
import { recordDigest } from '../../../lib/attestation';
import { localServGate } from '../../../lib/serv-guard';
import { readBoundedJson, BoundedBodyError } from '../../../lib/limited-json';
import { credentialParamInQuery, secretMatches } from '../../../lib/request-auth';
import { checkOwnerApproval, payeeOf, resolveBudgetBucket } from '../../../lib/owner-approval';
import { applyLedgerCheck, type ReserveResult } from '../../../lib/ledger';
import { resolveCumulativeCapCents, serverStores, sharedStoreMissing } from '../../../lib/server-ledger';
import { verifyEvidenceUrl } from '../../../lib/evidence-url';
import type { AuditEntry } from '../../../lib/audit-chain';

export const runtime = 'nodejs';
export const maxDuration = 60;
const storeUnavailable = () => respond({ code: 'LEDGER_UNAVAILABLE',
  error: 'The shared ledger could not be reached or updated. No signed review was returned and no payment was executed.' }, 503);
const respond = (data: unknown, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

type Envelope = {
  proposal: Proposal;
  ownerId?: string;
  budgetScope?: string;
  budgetWindow?: string;
  idempotencyKey?: string;
};

function parseEnvelope(body: unknown): Envelope | null {
  if (validProposal(body)) return { proposal: body };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!validProposal(b.proposal)) return null;
  const opt = (v: unknown) => v === undefined || (typeof v === 'string' && v.length <= 128);
  if (!opt(b.ownerId) || !opt(b.budgetScope) || !opt(b.budgetWindow) || !opt(b.idempotencyKey)) return null;
  return {
    proposal: b.proposal,
    ownerId: b.ownerId as string | undefined,
    budgetScope: b.budgetScope as string | undefined,
    budgetWindow: b.budgetWindow as string | undefined,
    idempotencyKey: b.idempotencyKey as string | undefined,
  };
}

export async function POST(req: NextRequest) {
  // Credentials belong in headers, never in the URL query string (logs,
  // history, proxies). Reject even a correct credential sent that way.
  const queryCredential = credentialParamInQuery(req.url);
  if (queryCredential) {
    return respond({ code: 'CREDENTIAL_IN_QUERY', error: `Credential parameter "${queryCredential}" must not be sent in the URL. Use the x-spendproof-access header.` }, 400);
  }
  if (process.env.SPENDPROOF_ENABLE_LIVE_SERV !== 'true') {
    return respond({code:'LIVE_SERV_DISABLED',error:'Live paid inference is disabled by default. Enable it explicitly in the server environment.'},503);
  }
  const key = process.env.SERV_REASONING_API_KEY;
  const model = process.env.SERV_MODEL;
  const access = process.env.SPENDPROOF_ACCESS_CODE;
  const auditSecret = process.env.SPENDPROOF_AUDIT_SECRET;
  const approvalSecret = process.env.SPENDPROOF_OWNER_APPROVAL_SECRET;
  if (!key || !model || !access || access.length < 16 || !auditSecret || auditSecret.length < 32 ||
      !approvalSecret || approvalSecret.length < 32) {
    return respond({ code: 'NOT_CONFIGURED', error: 'SERV integration is not configured. Set server API key, model, access code, a 32+ character signing secret and a 32+ character owner-approval secret.' }, 503);
  }
  if (sharedStoreMissing(process.env)) {
    return respond({ code: 'LEDGER_NOT_SHARED', error: 'This platform runs several instances. Set SPENDPROOF_DATABASE_URL so the cumulative cap holds across all of them.' }, 503);
  }
  if (!secretMatches(req.headers.get('x-spendproof-access') || '', access)) {
    return respond({ code: 'UNAUTHORIZED', error: 'Invalid project access code.' }, 401);
  }
  let body: unknown;
  try { body = await readBoundedJson(req, 6000); }
  catch (error) {
    return respond({
      code: error instanceof BoundedBodyError && error.status === 413 ? 'TOO_LARGE' : 'BAD_JSON',
      error: error instanceof Error ? error.message : 'Invalid request body.',
    }, error instanceof BoundedBodyError ? error.status : 400);
  }
  const envelope = parseEnvelope(body);
  if (!envelope) return respond({ code: 'INVALID', error: 'Invalid proposal.' }, 422);
  const proposal = envelope.proposal;

  const ownerCeiling=resolveOwnerCeilingCents(process.env.SPENDPROOF_MAX_SIGNED_TX_USD);
  if(ownerCeiling===null){
    return respond({code:'INVALID_OWNER_POLICY',error:'The server spending ceiling is not configured safely. No review has been signed.'},503);
  }
  let policy = evaluateSignedPolicy(proposal,ownerCeiling);
  if (policy.verdict === 'BLOCK') {
    return respond({ mode: 'policy', policy, serv: null, paymentExecuted: false });
  }

  // Owner approval must be a server-verifiable HMAC token binding amount,
  // currency, payee, expiry and a single-use nonce. A self-declared
  // boolean/header is rejected. Mint tokens with scripts/sign-owner-approval.mjs.
  const amountCents = cents(proposal.amountUsd);
  const payee = payeeOf(proposal.endpoint);
  const approval = amountCents !== null && payee !== null
    ? checkOwnerApproval(approvalSecret, req.headers.get('x-spendproof-owner-approval'),
        { amountCents, currency: 'USD', payee })
    : { ok: false as const, reasonCode: 'APPROVAL_MISMATCH' as const };
  const approvalBlock = (reasonCode: string) => {
    const check = { id: 'owner_approval', title: 'Signed owner approval',
      detail: `BLOCK ${reasonCode}: the live path requires an HMAC-signed, single-use owner approval for this amount and payee; self-declared approval is not accepted.`,
      passed: false };
    return respond({ mode: 'policy', policy: { ...policy, checks: [...policy.checks, check],
      reasons: [...policy.reasons, check.title], verdict: 'BLOCK' }, serv: null, paymentExecuted: false, code: reasonCode });
  };
  if (!approval.ok) return approvalBlock(approval.reasonCode);

  // Cumulative budget ledger: split payments accumulate per owner+scope+
  // window and hard-BLOCK past the server-owned cumulative cap, before any
  // paid inference is spent.
  const cumulativeCap = resolveCumulativeCapCents(process.env.SPENDPROOF_CUMULATIVE_CAP_USD, ownerCeiling);
  if (cumulativeCap === null) {
    return respond({code:'INVALID_OWNER_POLICY',error:'The cumulative budget cap is not configured safely. No review has been signed.'},503);
  }
  const windowKey = process.env.SPENDPROOF_LEDGER_WINDOW === 'daily' ? new Date().toISOString().slice(0, 10) : 'lifetime';
  const bucket = resolveBudgetBucket(approval.payload, windowKey, {
    ownerId: envelope.ownerId ?? req.headers.get('x-spendproof-owner-id'),
    budgetScope: envelope.budgetScope, budgetWindow: envelope.budgetWindow,
  });
  if (!bucket) {
    return respond({ code: 'BUDGET_IDENTITY_MISMATCH', error: 'Owner, budget scope and window come from the signed approval and the server; the request named different ones.' }, 403);
  }

  // Fetched only for a caller with a valid approval, and before the approval
  // is used up, so an unreachable evidence page does not cost the owner one.
  const evidence = await verifyEvidenceUrl(proposal.evidenceUrl);
  const evidenceCheck = { id: 'evidence_fetch', title: 'Evidence URL fetched by server',
    detail: evidence.ok
      ? `HTTP ${evidence.status} ${evidence.contentType}, ${evidence.bytes} bytes, SHA-256 ${evidence.sha256}, fetched ${evidence.fetchedAt} after ${evidence.redirects} redirect(s). Shows what the URL served, not that it is true.`
      : `BLOCK ${evidence.reasonCode}: the server could not safely fetch the evidence URL.`,
    passed: evidence.ok };
  policy = { ...policy, checks: [...policy.checks, evidenceCheck] };
  if (!evidence.ok) {
    policy = { ...policy, reasons: [...policy.reasons, evidenceCheck.title], verdict: 'BLOCK' };
    return respond({ mode: 'policy', policy, serv: null, paymentExecuted: false, code: evidence.reasonCode });
  }

  const { ledger, nonces, audit } = serverStores();
  const requestDigest = recordDigest(proposal);
  // Without a caller key, each approval is its own purchase: two approvals
  // for the same thing are two charges, not one replay.
  const idempotencyKey = envelope.idempotencyKey ?? `req-${recordDigest([requestDigest, approval.payload.nonce]).slice(0, 40)}`;
  const holder = randomUUID();
  // The approval is single use per signed review. A request that ends without
  // a verdict hands it back, so a cooldown or outage does not cost the owner one.
  const restoreApproval = async () => { await nonces.restore(approval.payload.nonce, holder).catch(() => false); };
  let reservation: ReserveResult;
  try {
    if (!await nonces.consume(approval.payload.nonce, approval.payload.expiresAt, holder)) return approvalBlock('APPROVAL_REPLAYED');
    reservation = await ledger.reserve({ ...bucket, capCents: cumulativeCap, amountCents: amountCents!, idempotencyKey, requestDigest });
  } catch { return storeUnavailable(); }
  policy = applyLedgerCheck(policy, reservation, ledger.mode);
  if (reservation.status === 'BLOCKED') {
    await restoreApproval();
    return respond({ mode: 'policy', policy, serv: null, paymentExecuted: false, code: reservation.reasonCode });
  }
  if (reservation.status === 'DUPLICATE') {
    await restoreApproval();
    // One reservation backs one signed review. Issuing another would allow a
    // second handoff that the cap never counted, and this request does not
    // own the reservation, so it must not release it either.
    return respond({ code: 'DUPLICATE_REQUEST', error: 'This idempotency key already has a reservation. It was not counted again and no second review was signed.' }, 409);
  }
  const attempt = reservation.entry!.attempt;
  // If releasing fails the amount simply stays reserved, which is the safe side.
  const releaseReservation = async () => { await ledger.release(idempotencyKey, attempt).catch(() => false); };
  const undo = async () => { await releaseReservation(); await restoreApproval(); };

  const graphEnabled=process.env.SPENDPROOF_ENABLE_COUNTERTRACE==='true';
  const graphModel=process.env.SERV_COUNTERTRACE_MODEL;
  const graphModelE=process.env.SERV_COUNTERTRACE_MODEL_E;
  const graphModelD=process.env.SERV_COUNTERTRACE_MODEL_D;
  const twoGraph=graphModelValid(graphModelE)&&graphModelValid(graphModelD)&&graphModelE!==graphModelD;
  if(graphEnabled&&!twoGraph&&!graphModelValid(graphModel)){
    await undo();
    return respond({code:'GRAPH_NOT_CONFIGURED',error:'COUNTERTRACE graph model is missing or invalid. No review was signed.'},503);
  }
  // No cross-instance quota is claimed: provider credit limits remain essential.
  const gate = localServGate.reserve();
  if (!gate.allowed) {
    await undo();
    return NextResponse.json({
      code:'SERV_THROTTLED',
      error:'A cooldown, concurrent-request lock or process-local daily limit is active.',
      reason:gate.reason,
      retryAfterSeconds:gate.retryAfterSeconds,
    },{status:429,headers:{'Cache-Control':'no-store','Retry-After':String(gate.retryAfterSeconds)}});
  }
  try {
    let countertrace:GraphReceipt|undefined;
    if(graphEnabled){
      try {
        // owner_authorized is now the verified signed approval, not a claim.
        const input=buildCountertraceCase(proposal,ownerCeiling,true);
        countertrace=twoGraph?await requestCountertraceTwoGraph(input,key,graphModelE!,graphModelD!):await requestCountertrace(input,key,graphModel!);
      } catch (error) {
        await undo();
        const code=error instanceof GraphRequestError?error.code:'GRAPH_AUDIT_MISMATCH';
        const message=code==='GRAPH_UPSTREAM'?'OpenServ rejected the graph request.':code==='GRAPH_NETWORK'?'OpenServ could not be reached.':code==='GRAPH_RESPONSE_INVALID'?'OpenServ returned an invalid graph response.':code==='GRAPH_CONFIGURATION'?'Graph configuration is incomplete.':'COUNTERTRACE audit conflicts with independently calculated policy.';
        return respond({code,error:message+' No review was signed or payment executed.',...(error instanceof GraphRequestError&&error.upstreamStatus?{upstreamStatus:error.upstreamStatus}:{})},502);
      }
      const allowed=countertrace.audit.decision==='ALLOW';
      const graphCheck={id:'countertrace_gate',title:'COUNTERTRACE graph audit',detail:'SHA-256 '+recordDigest(countertrace),passed:allowed};
      policy={...policy,checks:[...policy.checks,graphCheck],reasons:allowed?policy.reasons:[...policy.reasons,'COUNTERTRACE requires correction or review'],verdict:countertrace.audit.decision==='BLOCK'?'BLOCK':policy.verdict};
      // A verdict, not an outage: the approval stays used, or a caller could retry until the graph says ALLOW.
      if(!allowed){ await releaseReservation(); return respond({mode:'policy',policy,serv:null,countertrace,paymentExecuted:false}); }
    }
    const outcome=await requestServAssessment({
      proposal,policy,key,model,auditSecret,
    });
    if(!outcome.ok){
      await undo();
      return respond({
        code:outcome.code,
        error:outcome.error,
        policy,
        ...(outcome.upstreamStatus?{upstreamStatus:outcome.upstreamStatus}:{}),
      },outcome.status);
    }
    if(countertrace && Buffer.byteLength(JSON.stringify({attestation:outcome.data.attestation,proposal,policy:outcome.data.policy,serv:outcome.data.serv,countertrace}),'utf8')>17_000){ // leaves room for the audit receipt under the 18 KB verify limit
      await undo();
      return respond({code:'GRAPH_BUNDLE_TOO_LARGE',error:'The graph audit exceeds the verification limit. No signed review was returned.'},502);
    }
    // Count the spend, then log the decision. If either fails the caller gets
    // no signed review and the amount stays counted.
    const { payload } = outcome.data.attestation;
    let auditChain: AuditEntry;
    try {
      if (!await ledger.commit(idempotencyKey, attempt)) return storeUnavailable();
      auditChain = await audit.append(auditSecret, { kind: 'signed-decision', attestationDigest: recordDigest(outcome.data.attestation),
        requestDigest: payload.requestDigest, policyDigest: payload.policyDigest, assessmentDigest: payload.assessmentDigest });
    } catch { return storeUnavailable(); }
    return respond({...outcome.data,auditChain,...(countertrace?{countertrace}:{})});
  }finally{
    gate.release();
  }
}
