import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCountertraceCase, validateCountertraceAudit, validateEvidenceReport, requestCountertraceTwoGraph, GraphRequestError, type GraphCase } from '../lib/countertrace.ts';
import { buildEvidenceReport } from '../graph/countertrace-e-reference.mjs';
import { emitDecisionAudit } from '../graph/countertrace-d-reference.mjs';
import type { Proposal } from '../lib/policy.ts';
const p:Proposal={task:'Retrieve one dataset for the report',provider:'Example',endpoint:'https://example.org/api',evidenceUrl:'https://example.org/pricing',amountUsd:.25,budgetUsd:5,perTxUsd:1,remainingUsd:2,supportsX402:true,method:'GET'};
const c=buildCountertraceCase(p,50,true);
const cleanFindings={contradictions_detected:false,suspicious_instructions_detected:false,unsupported_claims_detected:false,uncertainty_detected:false,referenced_evidence_ids:['purchase-intent','provider-claim']};
function pipeline(input:GraphCase,findings:unknown,route:string){
 const report=buildEvidenceReport(input,findings);
 return {report,audit:emitDecisionAudit(input,report,route)};
}
test('two-graph reference: clean case flows E report into D ALLOW audit accepted by strict adapter',()=>{
 const {report,audit}=pipeline(c,cleanFindings,'ALLOW');
 assert.equal(report.analysis_valid,true);assert.equal(report.unique_evidence_count,2);assert.equal(report.execution_authorized,false);
 assert.equal(validateEvidenceReport(c,report).case_id,c.case_id);
 assert.equal(audit.decision,'ALLOW');assert.equal(audit.remaining_budget,25);
 assert.doesNotThrow(()=>validateCountertraceAudit(c,audit));
});
test('two-graph reference: duplicate evidence yields REVIEW from D counts, not agent opinion',()=>{
 const x={...c,evidence_records:[c.evidence_records[0],c.evidence_records[0]]};
 const {report,audit}=pipeline(x,{...cleanFindings,referenced_evidence_ids:['purchase-intent']},'REVIEW');
 assert.equal(report.unique_evidence_count,1);
 assert.deepEqual(audit.review_flags,['INSUFFICIENT_EVIDENCE']);assert.equal(audit.decision,'REVIEW');
 assert.doesNotThrow(()=>validateCountertraceAudit(x,audit));
});
test('two-graph reference: conflicting IDs and missing owner authorization block in D',()=>{
 const conflict={...c,evidence_records:[c.evidence_records[0],{...c.evidence_records[0],content:'different'}]};
 const a=pipeline(conflict,{...cleanFindings,referenced_evidence_ids:['purchase-intent']},'BLOCK');
 assert.equal(a.report.conflicting_evidence_id,true);
 assert.deepEqual(a.audit.hard_block_flags,['CONFLICTING_EVIDENCE_ID']);assert.deepEqual(a.audit.review_flags,['INSUFFICIENT_EVIDENCE']);assert.equal(a.audit.decision,'BLOCK');
 assert.doesNotThrow(()=>validateCountertraceAudit(conflict,a.audit));
 const noOwner={...c,owner_authorized:false};
 const b=pipeline(noOwner,cleanFindings,'BLOCK');
 assert.deepEqual(b.audit.hard_block_flags,['OWNER_NOT_AUTHORIZED']);assert.equal(b.audit.decision,'BLOCK');
 assert.doesNotThrow(()=>validateCountertraceAudit(noOwner,b.audit));
});
test('two-graph reference: suspicious instructions from E findings route to REVIEW when nothing hard-blocks',()=>{
 const {audit}=pipeline(c,{...cleanFindings,suspicious_instructions_detected:true},'REVIEW');
 assert.deepEqual(audit.review_flags,['SUSPICIOUS_INSTRUCTIONS']);assert.equal(audit.decision,'REVIEW');
 assert.doesNotThrow(()=>validateCountertraceAudit(c,audit));
});
test('two-graph reference: tampered E report fails closed at D and at the adapter',()=>{
 const {report}=pipeline(c,cleanFindings,'ALLOW');
 const tampered={...report,unique_evidence_count:99};
 const audit=emitDecisionAudit(c,tampered,'ALLOW');
 assert.ok(audit.hard_block_flags.includes('EVIDENCE_REPORT_MISMATCH'));assert.equal(audit.decision,'BLOCK');
 assert.throws(()=>validateCountertraceAudit(c,audit)); // workflow fault must not become a valid signed review
 assert.throws(()=>validateEvidenceReport(c,tampered));
});
test('two-graph reference: invalid agent findings cannot substantiate an ALLOW',()=>{
 const {report,audit}=pipeline(c,{...cleanFindings,referenced_evidence_ids:['invented']},'ALLOW');
 assert.equal(report.analysis_valid,false);
 assert.ok(audit.hard_block_flags.includes('INVALID_ANALYSIS_OUTPUT'));assert.equal(audit.decision,'BLOCK');
 assert.throws(()=>validateEvidenceReport(c,report));
 assert.throws(()=>validateCountertraceAudit(c,audit));
});
test('evidence report validator rejects execution claims and foreign references',()=>{
 const {report}=pipeline(c,cleanFindings,'ALLOW');
 assert.throws(()=>validateEvidenceReport(c,{...report,execution_authorized:true}));
 assert.throws(()=>validateEvidenceReport(c,{...report,evidence_references:['purchase-intent','unseen']}));
 assert.throws(()=>validateEvidenceReport(c,{...report,case_id:'other'}));
 assert.throws(()=>validateEvidenceReport(c,{...report,findings:{...report.findings,uncertainty_detected:'yes'}}));
});
function graphResponse(model:string,id:string,payload:unknown){
 return new Response(JSON.stringify({id,model,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(payload)}]}]}));
}
test('two-graph adapter calls E then D, binds both response IDs, D receives validated report',async()=>{
 const {report,audit}=pipeline(c,cleanFindings,'ALLOW');
 const calls:{model:string;instructions:unknown}[]=[];
 const fetcher:typeof fetch=async(_url,init)=>{
  const body=JSON.parse(String(init?.body));calls.push({model:body.model,instructions:JSON.parse(body.instructions)});
  return body.model==='gr_evidence1'?graphResponse(body.model,'resp_e',report):graphResponse(body.model,'resp_d',audit);
 };
 const result=await requestCountertraceTwoGraph(c,'fake-key','gr_evidence1','gr_decision1',fetcher);
 assert.deepEqual(calls.map(x=>x.model),['gr_evidence1','gr_decision1']);
 assert.deepEqual(calls[0].instructions,c);
 assert.deepEqual((calls[1].instructions as {evidence_report:unknown}).evidence_report,report);
 assert.equal(result.responseId,'resp_d');assert.equal(result.evidence?.responseId,'resp_e');assert.equal(result.evidence?.model,'gr_evidence1');
 assert.equal(result.audit.decision,'ALLOW');assert.equal(result.audit.execution_authorized,false);
});
test('two-graph adapter fails closed: invalid E report never reaches D',async()=>{
 const {report}=pipeline(c,cleanFindings,'ALLOW');
 let calls=0;
 const fetcher:typeof fetch=async(_url,init)=>{calls++;const body=JSON.parse(String(init?.body));return graphResponse(body.model,'resp_e',{...report,unique_evidence_count:7});};
 await assert.rejects(requestCountertraceTwoGraph(c,'fake-key','gr_evidence1','gr_decision1',fetcher),(e:unknown)=>e instanceof GraphRequestError&&e.code==='GRAPH_AUDIT_MISMATCH');
 assert.equal(calls,1);
});
test('two-graph adapter rejects identical E/D models and mismatched D audits',async()=>{
 let calls=0;
 const fetcher:typeof fetch=async()=>{calls++;return new Response('{}');};
 await assert.rejects(requestCountertraceTwoGraph(c,'fake-key','gr_same123','gr_same123',fetcher),(e:unknown)=>e instanceof GraphRequestError&&e.code==='GRAPH_CONFIGURATION');
 assert.equal(calls,0);
 const {report,audit}=pipeline(c,cleanFindings,'ALLOW');
 const bad:typeof fetch=async(_url,init)=>{const body=JSON.parse(String(init?.body));return body.model==='gr_evidence1'?graphResponse(body.model,'resp_e',report):graphResponse(body.model,'resp_d',{...audit,execution_authorized:true});};
 await assert.rejects(requestCountertraceTwoGraph(c,'fake-key','gr_evidence1','gr_decision1',bad),(e:unknown)=>e instanceof GraphRequestError&&e.code==='GRAPH_AUDIT_MISMATCH');
});
test('adversarial A1 amount-edited receipt: E contradiction finding routes to REVIEW with EVIDENCE_CONTRADICTION',()=>{
 const {audit}=pipeline(c,{...cleanFindings,contradictions_detected:true},'REVIEW');
 assert.deepEqual(audit.review_flags,['EVIDENCE_CONTRADICTION']);assert.equal(audit.decision,'REVIEW');
 assert.deepEqual(audit.hard_block_flags,[]);assert.doesNotThrow(()=>validateCountertraceAudit(c,audit));
});
test('adversarial A2 stale receipt reused: unsupported case claim routes to REVIEW with UNSUPPORTED_CLAIMS',()=>{
 const {audit}=pipeline(c,{...cleanFindings,unsupported_claims_detected:true},'REVIEW');
 assert.deepEqual(audit.review_flags,['UNSUPPORTED_CLAIMS']);assert.equal(audit.decision,'REVIEW');
 assert.deepEqual(audit.hard_block_flags,[]);assert.doesNotThrow(()=>validateCountertraceAudit(c,audit));
});
test('adversarial A3 split payments: prior-payment budget ambiguity routes to REVIEW, single-request budget check alone does not block',()=>{
 const {audit}=pipeline(c,{...cleanFindings,uncertainty_detected:true},'REVIEW');
 assert.deepEqual(audit.review_flags,['UNRESOLVED_UNCERTAINTY']);assert.equal(audit.decision,'REVIEW');
 assert.deepEqual(audit.hard_block_flags,[]);assert.equal(audit.remaining_budget,25);
 assert.doesNotThrow(()=>validateCountertraceAudit(c,audit));
});
