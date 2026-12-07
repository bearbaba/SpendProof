/**
 * Offline reference for COUNTERTRACE-D (Decision/Audit graph). Not deployed.
 * Pure JS, no network, credentials, payment or model inference.
 *
 * COUNTERTRACE-D owns the decision: it recomputes policy from the original
 * case, cross-checks the COUNTERTRACE-E evidence report against its own
 * counts, routes through a decision node, and emits the terminal audit.
 * Any disagreement with the evidence report, or an invalid analysis, is a
 * workflow fault: the emitted audit carries a hard flag the strict adapter
 * rejects, so no signed review can be produced from it (fail closed).
 *
 * Node map mirrored by this reference:
 *   D1 Script   policy-compute   -> computeDecision()
 *   D2 Decision route-decision   -> selectedRoute argument (Jev routing)
 *   D3 Script   audit-allow      -> emitDecisionAudit()
 *   D4 Script   audit-review     -> emitDecisionAudit()
 *   D5 Script   audit-block      -> emitDecisionAudit()
 */
import { countEvidence } from './countertrace-e-reference.mjs';
const SEMANTIC = [
  ['contradictions_detected', 'EVIDENCE_CONTRADICTION'],
  ['suspicious_instructions_detected', 'SUSPICIOUS_INSTRUCTIONS'],
  ['unsupported_claims_detected', 'UNSUPPORTED_CLAIMS'],
  ['uncertainty_detected', 'UNRESOLVED_UNCERTAINTY'],
];
const text = x => typeof x === 'string' && x.trim().length > 0;
const integer = x => Number.isSafeInteger(x) && x >= 0;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const meaning = {
  INVALID_INPUT: 'The case is structurally invalid.',
  INVALID_ANALYSIS_OUTPUT: 'The evidence analysis output is invalid.',
  EVIDENCE_REPORT_MISMATCH: 'The evidence report disagrees with independently counted evidence.',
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
export function computeDecision(input, report) {
  const p = object(input) ? input : {};
  const counted = countEvidence(input);
  const required = integer(p.required_evidence_count) && p.required_evidence_count > 0 ? p.required_evidence_count : null;
  const remaining = integer(p.approved_budget) && integer(p.requested_amount) ? p.approved_budget - p.requested_amount : null;
  const hard = [];
  const review = [];
  if (!counted.valid) hard.push('INVALID_INPUT');
  if (p.owner_authorized === false) hard.push('OWNER_NOT_AUTHORIZED');
  if (remaining !== null && remaining < 0) hard.push('BUDGET_EXCEEDED');
  if (counted.conflict) hard.push('CONFLICTING_EVIDENCE_ID');
  // The strict adapter requires INSUFFICIENT_EVIDENCE exactly when the
  // distinct count is below required, including conflict cases (matches the
  // verified single-graph console audits).
  if (counted.unique_evidence_count !== null && required !== null && counted.unique_evidence_count < required) review.push('INSUFFICIENT_EVIDENCE');
  const r = object(report) ? report : {};
  const reportCountsAgree = counted.recordsValid &&
    r.case_id === p.case_id && r.policy_version === p.policy_version &&
    r.unique_evidence_count === counted.unique_evidence_count &&
    r.required_evidence_count === required &&
    r.conflicting_evidence_id === counted.conflict &&
    Array.isArray(r.evidence_references) &&
    r.evidence_references.length === counted.evidence_references.length &&
    r.evidence_references.every(id => counted.seen.has(id)) &&
    r.execution_authorized === false;
  if (!reportCountsAgree) hard.push('EVIDENCE_REPORT_MISMATCH');
  const findingsValid = reportCountsAgree && r.analysis_valid === true && object(r.findings) &&
    SEMANTIC.every(([key]) => typeof r.findings[key] === 'boolean') &&
    Array.isArray(r.findings_referenced_ids) &&
    r.findings_referenced_ids.every(id => text(id) && counted.seen.has(id));
  if (!findingsValid) hard.push('INVALID_ANALYSIS_OUTPUT');
  else for (const [key, flag] of SEMANTIC) if (r.findings[key]) review.push(flag);
  const authoritative = hard.length ? 'BLOCK' : review.length ? 'REVIEW' : 'ALLOW';
  return {
    case_id: text(p.case_id) ? p.case_id : null,
    policy_version: text(p.policy_version) ? p.policy_version : null,
    authoritative_decision: authoritative,
    hard_block_flags: hard,
    review_flags: review,
    evidence_references: counted.evidence_references,
    unique_evidence_count: counted.unique_evidence_count,
    required_evidence_count: required,
    remaining_budget: remaining,
  };
}
export function emitDecisionAudit(input, report, selectedRoute) {
  // Recompute from the original case and report, never trust supplied flags.
  const p = computeDecision(input, report);
  const hard = [...p.hard_block_flags];
  if (selectedRoute !== p.authoritative_decision) hard.push('ROUTING_MISMATCH');
  const decision = hard.length ? 'BLOCK' : p.authoritative_decision;
  const flags = [...hard, ...p.review_flags];
  return {
    case_id: p.case_id, policy_version: p.policy_version, decision,
    authoritative_decision: p.authoritative_decision,
    hard_block_flags: hard, review_flags: p.review_flags,
    decisive_factors: flags.map(f => meaning[f]),
    evidence_references: p.evidence_references,
    missing_information: p.review_flags.map(f => meaning[f]),
    counterfactual_conditions: flags.map(f => 'Resolve: ' + meaning[f]),
    unique_evidence_count: p.unique_evidence_count,
    required_evidence_count: p.required_evidence_count,
    remaining_budget: p.remaining_budget, execution_authorized: false,
  };
}
