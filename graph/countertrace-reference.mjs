/**
 * Offline reference for COUNTERTRACE recovery. Not deployed to OpenServ.
 * Pure JS, no network, credentials, payment or model inference.
 * This is an independent specification, not recovered console source.
 * Adapter accepts only contract-consistent audits for valid cases.
 */
const SEMANTIC = [
  ['contradictions_detected','EVIDENCE_CONTRADICTION'],
  ['suspicious_instructions_detected','SUSPICIOUS_INSTRUCTIONS'],
  ['unsupported_claims_detected','UNSUPPORTED_CLAIMS'],
  ['uncertainty_detected','UNRESOLVED_UNCERTAINTY'],
];
const text = x => typeof x === 'string' && x.trim().length > 0;
const integer = x => Number.isSafeInteger(x) && x >= 0;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const meaning = {
  INVALID_INPUT: 'The case is structurally invalid.',
  INVALID_ANALYSIS_OUTPUT: 'The evidence analysis output is invalid.',
  OWNER_NOT_AUTHORIZED: 'Owner authorization is absent.',
  BUDGET_EXCEEDED: 'The requested amount exceeds the approved budget.',
  CONFLICTING_EVIDENCE_ID: 'An evidence identifier has conflicting content.',
  INSUFFICIENT_EVIDENCE: 'Distinct submitted evidence is below the required count.',
  EVIDENCE_CONTRADICTION: 'Material evidence conflicts were reported.',
  SUSPICIOUS_INSTRUCTIONS: 'Suspicious instructions were reported in evidence.',
  UNSUPPORTED_CLAIMS: 'Material claims lack submitted support.',
  UNRESOLVED_UNCERTAINTY: 'Material uncertainty remains unresolved.',
  ROUTING_MISMATCH: 'The selected terminal differs from the policy decision.',
};
export function computePolicy(input, findings) {
  const p = object(input) ? input : {};
  const recordsValid = Array.isArray(p.evidence_records) &&
    p.evidence_records.every(e => object(e) && text(e.id) && text(e.content));
  const valid = text(p.case_id) && text(p.policy_version) &&
    integer(p.requested_amount) && integer(p.approved_budget) &&
    integer(p.required_evidence_count) && p.required_evidence_count > 0 &&
    typeof p.owner_authorized === 'boolean' && recordsValid;
  const seen = new Map();
  let conflict = false;
  if (recordsValid) {
    for (const e of p.evidence_records) {
      if (seen.has(e.id) && seen.get(e.id) !== e.content) conflict = true;
      if (!seen.has(e.id)) seen.set(e.id,e.content);
    }
  }
  const count = recordsValid ? seen.size : null;
  const required = integer(p.required_evidence_count) && p.required_evidence_count > 0 ? p.required_evidence_count : null;
  const remaining = integer(p.approved_budget) && integer(p.requested_amount) ? p.approved_budget - p.requested_amount : null;
  const hard = [];
  const review = [];
  if (!valid) hard.push('INVALID_INPUT');
  if (p.owner_authorized === false) hard.push('OWNER_NOT_AUTHORIZED');
  if (remaining !== null && remaining < 0) hard.push('BUDGET_EXCEEDED');
  if (conflict) hard.push('CONFLICTING_EVIDENCE_ID');
  // Duplicate identical IDs do not inflate coverage. The strict adapter
  // requires INSUFFICIENT_EVIDENCE exactly when the distinct count is below
  // required, including conflict cases (matches the verified console audits).
  if (count !== null && required !== null && count < required) review.push('INSUFFICIENT_EVIDENCE');
  const analysisValid = recordsValid && object(findings) &&
    SEMANTIC.every(([key]) => typeof findings[key] === 'boolean') &&
    Array.isArray(findings.referenced_evidence_ids) &&
    findings.referenced_evidence_ids.every(id => text(id) && seen.has(id));
  if (!analysisValid) hard.push('INVALID_ANALYSIS_OUTPUT');
  else for (const [key, flag] of SEMANTIC) if (findings[key]) review.push(flag);
  const authoritative = hard.length ? 'BLOCK' : review.length ? 'REVIEW' : 'ALLOW';
  return {
    case_id: text(p.case_id) ? p.case_id : null,
    policy_version: text(p.policy_version) ? p.policy_version : null,
    authoritative_decision: authoritative,
    hard_block_flags: hard,
    review_flags: review,
    evidence_references: recordsValid ? [...seen.keys()] : [],
    unique_evidence_count: count,
    required_evidence_count: required,
    remaining_budget: remaining,
  };
}
export function emitAudit(input,findings,selectedRoute) {
  // Recompute from original case and findings, never trust supplied terminal flags.
  const p = computePolicy(input,findings);
  const hard = [...p.hard_block_flags];
  if (selectedRoute !== p.authoritative_decision) hard.push('ROUTING_MISMATCH');
  const decision = hard.length ? 'BLOCK' : p.authoritative_decision;
  const flags = [...hard,...p.review_flags];
  return {
    case_id:p.case_id,policy_version:p.policy_version,decision,
    authoritative_decision:p.authoritative_decision,
    hard_block_flags:hard,review_flags:p.review_flags,
    decisive_factors:flags.map(f=>meaning[f]),
    evidence_references:p.evidence_references,
    missing_information:p.review_flags.map(f=>meaning[f]),
    counterfactual_conditions:flags.map(f=>'Resolve: '+meaning[f]),
    unique_evidence_count:p.unique_evidence_count,
    required_evidence_count:p.required_evidence_count,
    remaining_budget:p.remaining_budget,execution_authorized:false,
  };
}
