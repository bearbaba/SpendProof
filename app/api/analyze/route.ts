import { NextRequest, NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'node:crypto';
import { validProposal } from '../../../lib/policy';
import { evaluateSignedPolicy, resolveOwnerCeilingCents } from '../../../lib/owner-policy';
import { requestServAssessment } from '../../../lib/serv-inference';
import { buildCountertraceCase, graphModelValid, requestCountertrace, requestCountertraceTwoGraph, GraphRequestError, type GraphReceipt } from '../../../lib/countertrace';
import { recordDigest } from '../../../lib/attestation';
import { localServGate } from '../../../lib/serv-guard';
import { readBoundedJson, BoundedBodyError } from '../../../lib/limited-json';

export const runtime = 'nodejs';
export const maxDuration = 60;
const respond = (data: unknown, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

function secretMatches(value: string, expected: string) {
  const a = createHash('sha256').update(value).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  if (process.env.SPENDPROOF_ENABLE_LIVE_SERV !== 'true') {
    return respond({code:'LIVE_SERV_DISABLED',error:'Live paid inference is disabled by default. Enable it explicitly in the server environment.'},503);
  }
  const key = process.env.SERV_REASONING_API_KEY;
  const model = process.env.SERV_MODEL;
  const access = process.env.SPENDPROOF_ACCESS_CODE;
  const auditSecret = process.env.SPENDPROOF_AUDIT_SECRET;
  if (!key || !model || !access || access.length < 16 || !auditSecret || auditSecret.length < 32) {
    return respond({ code: 'NOT_CONFIGURED', error: 'SERV integration is not configured. Set server API key, model, access code and a 32+ character signing secret.' }, 503);
  }
  if (!secretMatches(req.headers.get('x-spendproof-access') || '', access)) {
    return respond({ code: 'UNAUTHORIZED', error: 'Invalid project access code.' }, 401);
  }
  let proposal: unknown;
  try { proposal = await readBoundedJson(req, 6000); }
  catch (error) {
    return respond({
      code: error instanceof BoundedBodyError && error.status === 413 ? 'TOO_LARGE' : 'BAD_JSON',
      error: error instanceof Error ? error.message : 'Invalid request body.',
    }, error instanceof BoundedBodyError ? error.status : 400);
  }
  if (!validProposal(proposal)) return respond({ code: 'INVALID', error: 'Invalid proposal.' }, 422);

  const ownerCeiling=resolveOwnerCeilingCents(process.env.SPENDPROOF_MAX_SIGNED_TX_USD);
  if(ownerCeiling===null){
    return respond({code:'INVALID_OWNER_POLICY',error:'The server spending ceiling is not configured safely. No review has been signed.'},503);
  }
  let policy = evaluateSignedPolicy(proposal,ownerCeiling);
  if (policy.verdict === 'BLOCK') {
    return respond({ mode: 'policy', policy, serv: null, paymentExecuted: false });
  }
  const graphEnabled=process.env.SPENDPROOF_ENABLE_COUNTERTRACE==='true';
  const graphModel=process.env.SERV_COUNTERTRACE_MODEL;
  const graphModelE=process.env.SERV_COUNTERTRACE_MODEL_E;
  const graphModelD=process.env.SERV_COUNTERTRACE_MODEL_D;
  const twoGraph=graphModelValid(graphModelE)&&graphModelValid(graphModelD)&&graphModelE!==graphModelD;
  if(graphEnabled&&!twoGraph&&!graphModelValid(graphModel)){
    return respond({code:'GRAPH_NOT_CONFIGURED',error:'COUNTERTRACE graph model is missing or invalid. No review was signed.'},503);
  }
  // No cross-instance quota is claimed: provider credit limits remain essential.
  const gate = localServGate.reserve();
  if (!gate.allowed) {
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
        const input=buildCountertraceCase(proposal,ownerCeiling,req.headers.get('x-countertrace-owner-authorized')==='true');
        countertrace=twoGraph?await requestCountertraceTwoGraph(input,key,graphModelE!,graphModelD!):await requestCountertrace(input,key,graphModel!);
      } catch (error) {
        const code=error instanceof GraphRequestError?error.code:'GRAPH_AUDIT_MISMATCH';
        const message=code==='GRAPH_UPSTREAM'?'OpenServ rejected the graph request.':code==='GRAPH_NETWORK'?'OpenServ could not be reached.':code==='GRAPH_RESPONSE_INVALID'?'OpenServ returned an invalid graph response.':code==='GRAPH_CONFIGURATION'?'Graph configuration is incomplete.':'COUNTERTRACE audit conflicts with independently calculated policy.';
        return respond({code,error:message+' No review was signed or payment executed.',...(error instanceof GraphRequestError&&error.upstreamStatus?{upstreamStatus:error.upstreamStatus}:{})},502);
      }
      const allowed=countertrace.audit.decision==='ALLOW';
      const graphCheck={id:'countertrace_gate',title:'COUNTERTRACE graph audit',detail:'SHA-256 '+recordDigest(countertrace),passed:allowed};
      policy={...policy,checks:[...policy.checks,graphCheck],reasons:allowed?policy.reasons:[...policy.reasons,'COUNTERTRACE requires correction or review'],verdict:countertrace.audit.decision==='BLOCK'?'BLOCK':policy.verdict};
      if(!allowed)return respond({mode:'policy',policy,serv:null,countertrace,paymentExecuted:false});
    }
    const outcome=await requestServAssessment({
      proposal,policy,key,model,auditSecret,
    });
    if(!outcome.ok){
      return respond({
        code:outcome.code,
        error:outcome.error,
        policy,
        ...(outcome.upstreamStatus?{upstreamStatus:outcome.upstreamStatus}:{}),
      },outcome.status);
    }
    if(countertrace && Buffer.byteLength(JSON.stringify({attestation:outcome.data.attestation,proposal,policy:outcome.data.policy,serv:outcome.data.serv,countertrace}),'utf8')>18_000){
      return respond({code:'GRAPH_BUNDLE_TOO_LARGE',error:'The graph audit exceeds the verification limit. No signed review was returned.'},502);
    }
    return respond({...outcome.data,...(countertrace?{countertrace}:{})});
  }finally{
    gate.release();
  }
}
