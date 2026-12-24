import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import test, { after, before, beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PostgresAuditLog, verifyChain, type AuditRecord } from '../../lib/audit-chain.ts';
import { PostgresLedger, PostgresNonces } from '../../lib/ledger-postgres.ts';
import { Database } from '../../lib/postgres.ts';
import { createTestDatabase } from './database.ts';

const secret = 'this-test-secret-is-over-32-characters-long';
let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let a: Database, b: Database; // two instances: separate pools, nothing shared but the database

before(async () => {
  testDb = await createTestDatabase();
  a = new Database(testDb.url); b = new Database(testDb.url);
  // Both create the schema at once, as two cold starts would.
  await Promise.all([a, b].map(db => new PostgresLedger(db).totalCents('x', 'x')));
});
after(async () => { await a?.close(); await b?.close(); await testDb?.drop(); });
beforeEach(() => testDb.query('TRUNCATE spendproof_ledger_entries, spendproof_budget_buckets, spendproof_approval_nonces, spendproof_audit_log'));

const req = (key: string, extra = {}) => ({
  ownerId: 'owner-1', scope: 'default-budget', capCents: 500, amountCents: 50, idempotencyKey: key, ...extra,
});
const record = (n: number): AuditRecord => ({
  kind: 'signed-decision', attestationDigest: String(n).padStart(64, '0'),
  requestDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64), assessmentDigest: 'c'.repeat(64),
});
const count = <T>(items: T[], item: T) => items.filter(x => x === item).length;

test('two instances, 60 parallel requests: exactly the cap is reserved, none lost', async () => {
  const ledgers = [new PostgresLedger(a), new PostgresLedger(b)];
  const results = await Promise.all(Array.from({ length: 60 }, (_, i) => ledgers[i % 2].reserve(req(`k-${i}`))));
  assert.equal(count(results.map(r => r.status), 'RESERVED'), 10);
  assert.equal(count(results.map(r => r.reasonCode), 'CUMULATIVE_BUDGET_EXCEEDED'), 50);
  // Each winner saw a different running total: no update overwrote another.
  assert.deepEqual(results.filter(r => r.status === 'RESERVED').map(r => r.committedAfterCents).sort((x, y) => x - y),
    [50, 100, 150, 200, 250, 300, 350, 400, 450, 500]);
  for (const ledger of ledgers) assert.equal(await ledger.totalCents('owner-1', 'default-budget'), 500);
});

test('two separate processes racing never exceed the cap', async () => {
  const workers = ['w1', 'w2'].map(name => fork(fileURLToPath(new URL('./reserve-worker.ts', import.meta.url)), [name, '40'], {
    execArgv: ['--experimental-strip-types', '--no-warnings'], env: { ...process.env, SPENDPROOF_DATABASE_URL: testDb.url },
  }));
  await Promise.all(workers.map(w => once(w, 'message')));
  const replies = workers.map(w => once(w, 'message'));
  workers.forEach(w => w.send('go'));
  const outcomes = (await Promise.all(replies)).flatMap(([m]) => m as string[]);
  assert.equal(outcomes.length, 80);
  assert.equal(count(outcomes, 'RESERVED'), 33); // floor(1000 / 30)
  assert.equal(count(outcomes, 'CUMULATIVE_BUDGET_EXCEEDED'), 47);
  assert.equal(await new PostgresLedger(a).totalCents('owner-1', 'default-budget'), 990);
});

test('the same request sent to both instances at once is counted once', async () => {
  const ledgers = [new PostgresLedger(a), new PostgresLedger(b)];
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => ledgers[i % 2].reserve(req('same-key'))));
  assert.equal(count(results.map(r => r.status), 'RESERVED'), 1);
  assert.equal(count(results.map(r => r.status), 'DUPLICATE'), 19);
  assert.equal(await ledgers[0].totalCents('owner-1', 'default-budget'), 50);
});

test('one key raced across different budgets is reserved in exactly one', async () => {
  const ledgers = [new PostgresLedger(a), new PostgresLedger(b)];
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => ledgers[i % 2].reserve(req('shared', { scope: `scope-${i}` }))));
  assert.equal(count(results.map(r => r.status), 'RESERVED'), 1);
  assert.equal(count(results.map(r => r.reasonCode), 'IDEMPOTENCY_CONFLICT'), 9);
});

test('commit and release from another instance; committed spend survives a restart', async () => {
  const [one, two] = [new PostgresLedger(a), new PostgresLedger(b)];
  await one.reserve(req('c-1')); await one.reserve(req('c-2'));
  assert.equal(await two.commit('c-1'), true);
  assert.equal(await two.commit('c-1'), true); // idempotent
  assert.equal(await two.release('c-1'), false); // committed stays
  assert.equal(await two.release('c-2'), true);
  assert.equal(await one.commit('c-2'), false); // released cannot come back
  assert.equal(await one.commit('unknown'), false);
  const restarted = new Database(testDb.url);
  try {
    assert.equal(await new PostgresLedger(restarted).totalCents('owner-1', 'default-budget'), 50);
    assert.equal((await new PostgresLedger(restarted).reserve(req('c-1'))).status, 'DUPLICATE');
  } finally { await restarted.close(); }
});

test('reserve, commit and release mixed in parallel leave a consistent total', async () => {
  const ledgers = [new PostgresLedger(a), new PostgresLedger(b)];
  const kept = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const ledger = ledgers[i % 2];
    if ((await ledger.reserve(req(`m-${i}`))).status !== 'RESERVED') return 0;
    if (i % 3 === 0) { assert.equal(await ledger.release(`m-${i}`), true); return 0; }
    assert.equal(await ledger.commit(`m-${i}`), true);
    return 50;
  }));
  const total = kept.reduce<number>((x, y) => x + y, 0);
  assert.ok(total > 0 && total <= 500);
  assert.equal(await ledgers[0].totalCents('owner-1', 'default-budget'), total);
});

test('an approval nonce raced on two instances is used once', async () => {
  const nonces = [new PostgresNonces(a), new PostgresNonces(b)];
  const wins = await Promise.all(Array.from({ length: 20 }, (_, i) => nonces[i % 2].consume('nonce-0001', '2026-12-22T03:10:00Z')));
  assert.equal(count(wins, true), 1);
});

test('a released request raced for retry on two instances is reserved once', async () => {
  const ledgers = [new PostgresLedger(a), new PostgresLedger(b)];
  await ledgers[0].reserve(req('retry'));
  assert.equal(await ledgers[0].release('retry', 1), true);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => ledgers[i % 2].reserve(req('retry'))));
  assert.equal(count(results.map(r => r.status), 'RESERVED'), 1);
  assert.equal(count(results.map(r => r.status), 'DUPLICATE'), 19);
  assert.equal(results.find(r => r.status === 'RESERVED')!.entry!.attempt, 2);
  // Late calls from attempt 1 change nothing.
  assert.equal(await ledgers[1].release('retry', 1), false);
  assert.equal(await ledgers[1].commit('retry', 1), false);
  assert.equal(await ledgers[0].totalCents('owner-1', 'default-budget'), 50);
  assert.equal(await ledgers[1].commit('retry', 2), true);
});

test('a crashed reservation is dropped after 15 minutes and can no longer be committed', async () => {
  const ledger = new PostgresLedger(a);
  await ledger.reserve(req('spent', { amountCents: 100 })); await ledger.commit('spent');
  await ledger.reserve(req('dead', { amountCents: 400 }));
  await testDb.query(`UPDATE spendproof_ledger_entries SET updated_at = (now() - interval '14 minutes')::text`);
  assert.equal((await ledger.reserve(req('next'))).reasonCode, 'CUMULATIVE_BUDGET_EXCEEDED');
  await testDb.query(`UPDATE spendproof_ledger_entries SET updated_at = (now() - interval '16 minutes')::text`);
  assert.equal((await new PostgresLedger(b).reserve(req('next'))).status, 'RESERVED');
  assert.equal(await ledger.commit('dead'), false);
  assert.equal(await ledger.totalCents('owner-1', 'default-budget'), 150);
});

test('dropping abandoned reservations while they are being committed never loses or exceeds spend', async () => {
  const [one, two] = [new PostgresLedger(a), new PostgresLedger(b)];
  for (let i = 0; i < 10; i++) await one.reserve(req(`old-${i}`));
  await testDb.query(`UPDATE spendproof_ledger_entries SET updated_at = (now() - interval '16 minutes')::text`);
  const [commits, reserves] = await Promise.all([
    Promise.all(Array.from({ length: 10 }, (_, i) => one.commit(`old-${i}`))),
    Promise.all(Array.from({ length: 10 }, (_, i) => two.reserve(req(`new-${i}`)))),
  ]);
  const signedOrHeld = count(commits, true) + count(reserves.map(r => r.status), 'RESERVED');
  assert.ok(signedOrHeld <= 10);
  assert.equal(await one.totalCents('owner-1', 'default-budget'), signedOrHeld * 50);
});

test('a nonce is given back only by its holder, also from another instance', async () => {
  const [one, two] = [new PostgresNonces(a), new PostgresNonces(b)];
  assert.equal(await one.consume('nonce-0002', 'x', 'holder-1'), true);
  assert.equal(await two.restore('nonce-0002', 'holder-2'), false);
  assert.equal(await two.restore('nonce-0002', 'holder-1'), true);
  assert.equal(await two.consume('nonce-0002', 'x', 'holder-2'), true);
  assert.equal(await one.restore('nonce-0002', 'holder-1'), false);
});

test('tables from the first release are upgraded in place', async () => {
  await testDb.query('ALTER TABLE spendproof_ledger_entries DROP COLUMN attempt; ALTER TABLE spendproof_approval_nonces DROP COLUMN holder');
  const upgraded = new Database(testDb.url);
  try {
    assert.equal((await new PostgresLedger(upgraded).reserve(req('after-upgrade'))).entry?.attempt, 1);
    assert.equal(await new PostgresNonces(upgraded).consume('nonce-0003', 'x', 'h'), true);
  } finally { await upgraded.close(); }
});

test('two instances appending in parallel build one unbroken chain', async () => {
  const logs = [new PostgresAuditLog(a), new PostgresAuditLog(b)];
  const receipts = await Promise.all(Array.from({ length: 30 }, (_, i) => logs[i % 2].append(secret, record(i))));
  const report = verifyChain(await logs[0].all(), { secret, expected: receipts });
  assert.deepEqual([report.ok, report.length], [true, 30]);
});

const verifyCli = (args: string[]) => new Promise<{ code: number; out: string }>(resolve => execFile(process.execPath,
  ['--experimental-strip-types', '--no-warnings', 'scripts/verify-audit-chain.mjs', ...args],
  { env: { ...process.env, SPENDPROOF_DATABASE_URL: testDb.url, SPENDPROOF_AUDIT_SECRET: secret } },
  (error, stdout) => resolve({ code: error ? Number(error.code) : 0, out: stdout })));

test('editing or cutting the stored log is detected by npm run audit:verify', async () => {
  const log = new PostgresAuditLog(a);
  for (let i = 0; i < 4; i++) await log.append(secret, record(i));
  const last = (await log.get(4))!;
  const anchor = ['--expect', `4:${last.entryHash}`];
  assert.equal((await verifyCli(anchor)).code, 0);

  await testDb.query(`UPDATE spendproof_audit_log SET record = replace(record, 'bbbb', 'ffff') WHERE seq = 2`);
  const edited = await verifyCli([]);
  assert.equal(edited.code, 1);
  assert.match(edited.out, /"seq": 2,\s+"problem": "ALTERED_ENTRY"/);
  await testDb.query(`UPDATE spendproof_audit_log SET record = replace(record, 'ffff', 'bbbb') WHERE seq = 2`);
  assert.equal((await verifyCli(anchor)).code, 0);

  await testDb.query('DELETE FROM spendproof_audit_log WHERE seq = 4');
  const cut = await verifyCli(anchor);
  assert.equal(cut.code, 1);
  assert.match(cut.out, /ANCHOR_MISSING/);
  await testDb.query('DELETE FROM spendproof_audit_log WHERE seq = 2');
  assert.equal((await verifyCli([])).code, 1);
});

test('the log refuses to grow on top of an edited last entry', async () => {
  const log = new PostgresAuditLog(a);
  await log.append(secret, record(1));
  await testDb.query(`UPDATE spendproof_audit_log SET recorded_at = '2020-01-01T00:00:00.000Z'`);
  await assert.rejects(log.append(secret, record(2)), /AUDIT_CHAIN_BROKEN/);
});
