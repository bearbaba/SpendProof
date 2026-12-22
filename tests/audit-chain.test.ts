import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditEntryHash, checkAnchor, GENESIS_HASH, MemoryAuditLog, nextAuditEntry, verifyChain,
  type AuditEntry, type AuditLog, type AuditRecord,
} from '../lib/audit-chain.ts';

const secret = 'this-test-secret-is-over-32-characters-long';
const record = (n: number): AuditRecord => ({
  kind: 'signed-decision', attestationDigest: String(n).repeat(64),
  requestDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64), assessmentDigest: 'c'.repeat(64),
});
function chain(length = 5): AuditEntry[] {
  const entries: AuditEntry[] = [];
  for (let i = 1; i <= length; i++) entries.push(nextAuditEntry(secret, entries.at(-1), record(i)));
  return entries;
}
const problemsOf = (entries: AuditEntry[], options = {}) => verifyChain(entries, options).problems.map(p => `${p.seq}:${p.problem}`);
/** Edit one entry and recompute every hash after it, as an attacker without the secret could. */
function rewrite(entries: AuditEntry[], index: number, text: string): AuditEntry[] {
  let prevHash = entries[index].prevHash;
  return entries.map((e, i) => {
    if (i < index) return e;
    const next = { ...e, prevHash, record: i === index ? text : e.record };
    prevHash = next.entryHash = auditEntryHash(next);
    return next;
  });
}

test('an untouched chain verifies with and without the secret', () => {
  const entries = chain();
  assert.equal(entries[0].prevHash, GENESIS_HASH);
  assert.deepEqual(verifyChain(entries, { secret }), { ok: true, length: 5, headHash: entries[4].entryHash, problems: [] });
  assert.equal(verifyChain(entries).ok, true);
  assert.equal(verifyChain([]).ok, true);
});

test('silently editing any field of any entry is detected', () => {
  const entries = chain();
  for (let i = 0; i < entries.length; i++) {
    for (const edit of [
      { record: JSON.stringify({ ...record(i + 1), policyDigest: 'f'.repeat(64) }) },
      { recordedAt: '2020-01-01T00:00:00.000Z' }, { prevHash: 'd'.repeat(64) },
      { entryHash: 'e'.repeat(64) }, { seq: 99 },
    ]) {
      const edited = entries.map((e, j) => j === i ? { ...e, ...edit } : e);
      assert.equal(verifyChain(edited).ok, false, `${i} ${JSON.stringify(edit)}`);
    }
    assert.equal(verifyChain(entries.map((e, j) => j === i ? { ...e, mac: '0'.repeat(64) } : e), { secret }).ok, false);
  }
});

test('deleting, reordering, duplicating or inserting an entry is detected', () => {
  const [a, b, c, d, e] = chain();
  for (const changed of [[a, b, d, e], [b, c, d, e], [a, c, b, d, e], [a, b, b, c, d, e], [a, b, { ...c, seq: 3 }, c, d, e]]) {
    assert.equal(verifyChain(changed).ok, false);
  }
});

test('recomputing all later hashes after an edit still fails without the secret', () => {
  const forged = rewrite(chain(), 1, JSON.stringify(record(9)));
  assert.equal(verifyChain(forged).ok, true, 'plain hashes alone cannot see this');
  assert.deepEqual(problemsOf(forged, { secret }), ['2:BAD_MAC', '3:BAD_MAC', '4:BAD_MAC', '5:BAD_MAC']);
});

test('a cut-off tail or a full rewrite with the secret is caught by a kept receipt', () => {
  const entries = chain();
  const expected = [{ seq: 5, entryHash: entries[4].entryHash }];
  assert.equal(verifyChain(entries, { secret, expected }).ok, true);
  assert.equal(verifyChain(entries.slice(0, 3), { secret }).ok, true, 'invisible without a receipt');
  assert.deepEqual(problemsOf(entries.slice(0, 3), { secret, expected }), ['5:ANCHOR_MISSING']);
  const rebuilt: AuditEntry[] = [];
  for (let i = 1; i <= 5; i++) rebuilt.push(nextAuditEntry(secret, rebuilt.at(-1), record(i === 2 ? 9 : i)));
  assert.equal(verifyChain(rebuilt, { secret }).ok, true);
  assert.deepEqual(problemsOf(rebuilt, { secret, expected }), ['5:ANCHOR_MISMATCH']);
});

test('an edited tail is never extended, and short secrets are refused', () => {
  const last = chain().at(-1)!;
  assert.throws(() => nextAuditEntry(secret, { ...last, record: '{}' }, record(6)), /AUDIT_CHAIN_BROKEN/);
  assert.throws(() => nextAuditEntry('short', undefined, record(1)), /at least 32/);
});

test('receipts: genuine, forged, for another decision, edited log, removed entry', async () => {
  const log = new MemoryAuditLog();
  const first = await log.append(secret, record(1));
  const receipt = await log.append(secret, record(2));
  const digest = record(2).attestationDigest;
  const durable = (entry?: AuditEntry): AuditLog => ({ mode: 'test', durable: true, append: log.append, all: async () => [], get: async () => entry });

  assert.equal(await checkAnchor(secret, undefined, digest, log), 'not-provided');
  assert.equal(await checkAnchor(secret, receipt, digest, log), 'anchored');
  assert.equal(await checkAnchor(secret, receipt, digest, durable(receipt)), 'anchored');
  for (const forged of [{ ...receipt, recordedAt: 'x' }, { ...receipt, mac: '0'.repeat(64) }, { ...receipt, seq: 0 }, first, 'text', [], {}]) {
    assert.equal(await checkAnchor(secret, forged, digest, log), 'mismatch', JSON.stringify(forged));
  }
  assert.equal(await checkAnchor(secret, receipt, digest, durable({ ...receipt, record: '{}' })), 'mismatch');
  assert.equal(await checkAnchor(secret, receipt, digest, durable()), 'missing-from-log');
  assert.equal(await checkAnchor(secret, receipt, digest, new MemoryAuditLog()), 'receipt-only');
});
