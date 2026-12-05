import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { buildCountertraceCase, validateCountertraceAudit, requestCountertrace, COUNTERTRACE_ENDPOINT, GraphRequestError, type GraphCase } from '../lib/countertrace.ts';
import type { Proposal } from '../lib/policy.ts';
const p:Proposal={task:'Retrieve one dataset for the report',provider:'Example',endpoint:'https://example.org/api',evidenceUrl:'https://example.org/pricing',amountUsd:.25,budgetUsd:5,perTxUsd:1,remainingUsd:2,supportsX402:true,method:'GET'};
const c=buildCountertraceCase(p,50,true);
function audit(input:GraphCase,hard:string[]=[],review:string[]=[]){
 const decision=hard.length?'BLOCK':review.length?'REVIEW':'ALLOW';
 return {case_id:input.case_id,policy_version:input.policy_version,decision,authoritative_decision:decision,hard_block_flags:hard,review_flags:review,
 decisive_factors:[],evidence_references:[...new Set(input.evidence_records.map(x=>x.id))],missing_information:[],counterfactual_conditions:[],
 unique_evidence_count:new Set(input.evidence_records.map(x=>x.id)).size,required_evidence_count:input.required_evidence_count,remaining_budget:input.approved_budget-input.requested_amount,execution_authorized:false};
}
test('case uses exact purchase and tightest ceiling in cents',()=>{assert.equal(c.requested_amount,25);assert.equal(c.approved_budget,50);assert.equal(c.evidence_records.length,2);assert.equal(buildCountertraceCase(p,50,false).owner_authorized,false);});
test('valid graph ALLOW never authorizes execution',()=>{assert.equal(validateCountertraceAudit(c,audit(c)).decision,'ALLOW');assert.throws(()=>validateCountertraceAudit(c,{...audit(c),execution_authorized:true}));});
test('missing owner authorization must block with exact flag',()=>{const x={...c,owner_authorized:false};assert.equal(validateCountertraceAudit(x,audit(x,['OWNER_NOT_AUTHORIZED'])).decision,'BLOCK');assert.throws(()=>validateCountertraceAudit(x,audit(x)));});
test('budget exceed blocks; boundary accepts zero remaining',()=>{const x={...c,requested_amount:51};assert.equal(validateCountertraceAudit(x,audit(x,['BUDGET_EXCEEDED'])).decision,'BLOCK');assert.throws(()=>validateCountertraceAudit(x,audit(x)));const y={...c,requested_amount:50};assert.equal(validateCountertraceAudit(y,audit(y)).remaining_budget,0);});
test('duplicates cannot inflate coverage and conflicting IDs block',()=>{const x={...c,evidence_records:[c.evidence_records[0],c.evidence_records[0]]};assert.equal(validateCountertraceAudit(x,audit(x,[],['INSUFFICIENT_EVIDENCE'])).decision,'REVIEW');assert.throws(()=>validateCountertraceAudit(x,{...audit(x),unique_evidence_count:2}));const y={...x,evidence_records:[x.evidence_records[0],{...x.evidence_records[0],content:'different'}]};assert.equal(validateCountertraceAudit(y,audit(y,['CONFLICTING_EVIDENCE_ID'],['INSUFFICIENT_EVIDENCE'])).decision,'BLOCK');});
test('integrity flags, unknown references, wrong IDs and altered decisions fail closed',()=>{for(const x of [{hard_block_flags:['INTEGRITY_FAILURE']},{evidence_references:['unseen']},{case_id:'unrelated'},{decision:'REVIEW'},{remaining_budget:0},{review_flags:['INVENTED']},{authoritative_decision:'BLOCK'}])assert.throws(()=>validateCountertraceAudit(c,{...audit(c),...x}));});
test('graph API mock uses fixed endpoint and untrusted user input, returns actual audit',async()=>{let called=0;const model='gr_test123';const fetcher:typeof fetch=async(url,init)=>{called++;assert.equal(url,COUNTERTRACE_ENDPOINT);const body=JSON.parse(String(init?.body));assert.equal(body.model,model);assert.deepEqual(JSON.parse(body.instructions),c);assert.equal(body.stream,false);assert.equal(body.input.includes(p.task),false);assert.equal(init?.redirect,'error');return new Response(JSON.stringify({id:'resp_mock',model,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(audit(c))}]}]}));};const result=await requestCountertrace(c,'fake-key',model,fetcher);assert.equal(result.responseId,'resp_mock');assert.equal(result.audit.decision,'ALLOW');assert.equal(called,1);});
test('wrong model, tool calls, unsafe graph output and upstream error rejected',async()=>{const model='gr_test123';for(const body of [{id:'r',model:'gr_other',output_text:JSON.stringify(audit(c))},{id:'r',model,output:[{type:'function_call'}]},{id:'r',model,output_text:JSON.stringify({...audit(c),execution_authorized:true})}])await assert.rejects(requestCountertrace(c,'fake-key',model,async()=>new Response(JSON.stringify(body))));await assert.rejects(requestCountertrace(c,'fake-key',model,async()=>new Response('',{status:502})));});

test('observed console failure patterns cannot pass as valid graph decisions',()=>{
 const x={...c,owner_authorized:false};
 for(const patch of [{decision:'denied',authoritative_decision:'denied'},{hard_block_flags:[],review_flags:['owner_not_authorized']},{remaining_budget:0.0003},{evidence_references:[{id:'purchase-intent'}]}])assert.throws(()=>validateCountertraceAudit(x,{...audit(x,['OWNER_NOT_AUTHORIZED']),...patch}));
 assert.throws(()=>validateCountertraceAudit(c,{...audit(c),remaining_budget:0.001}));
 assert.throws(()=>validateCountertraceAudit(c,{...audit(c),hard_block_flags:['evidence_record_validation']}));
});
test('ALLOW cannot omit submitted references or report unresolved missing information',()=>{
 assert.throws(()=>validateCountertraceAudit(c,{...audit(c),evidence_references:[]}));
 assert.throws(()=>validateCountertraceAudit(c,{...audit(c),missing_information:['Missing material record']}));
});
test('case identity changes with authorization and effective ceiling',()=>{
 assert.notEqual(buildCountertraceCase(p,50,true).case_id,buildCountertraceCase(p,50,false).case_id);
 assert.notEqual(buildCountertraceCase(p,50,true).case_id,buildCountertraceCase(p,51,true).case_id);
});
test('provider rejection, schema rejection and invariant rejection have safe distinct codes',async()=>{
 const model='gr_test123';
 for(const [response,code] of [
  [new Response('',{status:402}),'GRAPH_UPSTREAM'],
  [new Response(JSON.stringify({id:'r',model,output:[{type:'message',role:'assistant',content:[{type:'refusal',refusal:'no'}]}],output_text:JSON.stringify(audit(c))})),'GRAPH_RESPONSE_INVALID'],
  [new Response(JSON.stringify({id:'r',model,output_text:JSON.stringify({...audit(c),remaining_budget:0.001})})),'GRAPH_AUDIT_MISMATCH'],
  [new Response('x'.repeat(64_001)),'GRAPH_RESPONSE_INVALID'],
 ] as const) await assert.rejects(requestCountertrace(c,'fake-key',model,async()=>response),(e:unknown)=>e instanceof GraphRequestError&&e.code===code);
 await assert.rejects(requestCountertrace(c,'fake-key',model,async()=>{throw Error('secret upstream text')}),(e:unknown)=>e instanceof GraphRequestError&&e.code==='GRAPH_NETWORK'&&!e.message.includes('secret'));
});

test('acceptance CLI is offline unless explicitly enabled and fails without credentials',()=>{
 const env={...process.env,SERV_REASONING_API_KEY:'',SERV_COUNTERTRACE_MODEL:'gr_test123'};
 const run=(args:string[])=>spawnSync(process.execPath,['--experimental-strip-types','scripts/accept-countertrace.mjs',...args],{env,encoding:'utf8',timeout:5000});
 const dry=run(['--case=duplicate']);assert.equal(dry.status,0);const result=JSON.parse(dry.stdout);assert.equal(result.status,'COUNTERTRACE_PREFLIGHT_PASS');assert.equal(result.networkCalls,0);assert.equal(result.expected,'REVIEW');
 const missing=run(['--live']);assert.equal(missing.status,2);assert.match(missing.stderr,/GRAPH_KEY_MISSING/);
});
