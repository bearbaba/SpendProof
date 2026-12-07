/**
 * Offline reference for COUNTERTRACE-E (Evidence graph). Not deployed to OpenServ.
 * Pure JS, no network, credentials, payment or model inference.
 *
 * COUNTERTRACE-E owns evidence analysis only: deterministic counting of
 * distinct submitted identifiers, conflict detection, and the semantic
 * findings produced by its agent node. It never decides ALLOW/REVIEW/BLOCK
 * and never authorizes execution. COUNTERTRACE-D consumes this report.
 *
 * Node map mirrored by this reference:
 *   E1 Script  count-evidence     -> countEvidence()
 *   E2 Agent   read-evidence      -> findings argument (LLM output, untrusted)
 *   E3 Script  validate-findings  -> buildEvidenceReport()
 */
const text = x => typeof x === 'string' && x.trim().length > 0;
const integer = x => Number.isSafeInteger(x) && x >= 0;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const FINDING_KEYS = [
  'contradictions_detected',
  'suspicious_instructions_detected',
  'unsupported_claims_detected',
  'uncertainty_detected',
];
export function countEvidence(input) {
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
      if (!seen.has(e.id)) seen.set(e.id, e.content);
    }
  }
  return {
    valid,
    recordsValid,
    seen,
    conflict,
    unique_evidence_count: recordsValid ? seen.size : null,
    evidence_references: recordsValid ? [...seen.keys()] : [],
  };
}
export function buildEvidenceReport(input, findings) {
  const p = object(input) ? input : {};
  const counted = countEvidence(input);
  const findingsValid = counted.recordsValid && object(findings) &&
    FINDING_KEYS.every(k => typeof findings[k] === 'boolean') &&
    Array.isArray(findings.referenced_evidence_ids) &&
    findings.referenced_evidence_ids.every(id => text(id) && counted.seen.has(id));
  const report = {
    case_id: text(p.case_id) ? p.case_id : null,
    policy_version: text(p.policy_version) ? p.policy_version : null,
    unique_evidence_count: counted.unique_evidence_count,
    required_evidence_count: integer(p.required_evidence_count) && p.required_evidence_count > 0 ? p.required_evidence_count : null,
    conflicting_evidence_id: counted.conflict,
    evidence_references: counted.evidence_references,
    findings: {
      contradictions_detected: findingsValid ? findings.contradictions_detected : false,
      suspicious_instructions_detected: findingsValid ? findings.suspicious_instructions_detected : false,
      unsupported_claims_detected: findingsValid ? findings.unsupported_claims_detected : false,
      uncertainty_detected: findingsValid ? findings.uncertainty_detected : false,
    },
    findings_referenced_ids: findingsValid ? [...findings.referenced_evidence_ids] : [],
    analysis_valid: findingsValid,
    execution_authorized: false,
  };
  return report;
}
