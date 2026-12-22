import assert from 'node:assert/strict';
import test from 'node:test';
import { asAsyncLedger, BudgetLedger, MemoryLedgerStore } from '../lib/ledger.ts';
import { asNonceConsumer, checkOwnerApproval, MemoryNonceStore, mintOwnerApproval, resolveBudgetBucket, type OwnerApprovalPayload } from '../lib/owner-approval.ts';
import { createStores, sharedStoreMissing } from '../lib/server-ledger.ts';

const SECRET = 'test-owner-approval-secret-0123456789abcdef';
const NOW = new Date('2026-12-22T03:00:00Z');
const expected = { amountCents: 25, currency: 'USD' as const, payee: 'api.example.org' };
const approval: OwnerApprovalPayload = {
  kind: 'SPENDPROOF_OWNER_APPROVAL_V1', ownerId: 'owner-1', ...expected, nonce: 'nonce-0001',
  issuedAt: '2026-12-22T02:55:00Z', expiresAt: '2026-12-22T03:10:00Z',
};
const req = (key: string, digest?: string) => ({
  ownerId: 'owner-1', scope: 'default-budget', capCents: 100, amountCents: 25, idempotencyKey: key,
  ...(digest ? { requestDigest: digest } : {}),
});

test('one idempotency key cannot cover two different purchases of the same price', () => {
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  assert.equal(ledger.reserve(req('key-1', 'a'.repeat(64))).status, 'RESERVED');
  assert.equal(ledger.reserve(req('key-1', 'a'.repeat(64))).status, 'DUPLICATE');
  assert.equal(ledger.reserve(req('key-1', 'b'.repeat(64))).reasonCode, 'IDEMPOTENCY_CONFLICT');
  assert.equal(ledger.reserve(req('key-2', 'not-a-digest')).reasonCode, 'INVALID_LEDGER_REQUEST');
});

test('a caller cannot open a fresh budget by naming another owner, scope or window', () => {
  const bucket = { ownerId: 'owner-1', scope: 'default-budget', windowKey: 'lifetime' };
  assert.deepEqual(resolveBudgetBucket(approval, 'lifetime', {}), bucket);
  assert.deepEqual(resolveBudgetBucket(approval, 'lifetime', { ownerId: 'owner-1', budgetScope: 'default-budget', budgetWindow: 'lifetime' }), bucket);
  for (const claims of [{ ownerId: 'owner-2' }, { ownerId: '' }, { budgetScope: 'fresh' }, { budgetWindow: '2026-12-23' }]) {
    assert.equal(resolveBudgetBucket(approval, 'lifetime', claims), null, JSON.stringify(claims));
  }
});

test('another budget scope needs the owner signature', () => {
  const token = mintOwnerApproval(SECRET, { ...approval, budgetScope: 'research' });
  const verdict = checkOwnerApproval(SECRET, token, expected, NOW);
  assert.ok(verdict.ok);
  assert.equal(resolveBudgetBucket(verdict.payload, 'lifetime', {})?.scope, 'research');
  const [body, sig] = token.split('.');
  for (const scope of ['fresh', undefined]) {
    const edited = { ...JSON.parse(Buffer.from(body, 'base64url').toString()), budgetScope: scope };
    const forged = Buffer.from(JSON.stringify(edited)).toString('base64url') + '.' + sig;
    assert.deepEqual(checkOwnerApproval(SECRET, forged, expected, NOW), { ok: false, reasonCode: 'APPROVAL_BAD_SIGNATURE' });
  }
});

test('parallel requests in one process: the async ledger stays under the cap', async () => {
  const ledger = asAsyncLedger(new BudgetLedger(new MemoryLedgerStore()));
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => ledger.reserve(req(`p-${i}`))));
  assert.equal(results.filter(r => r.status === 'RESERVED').length, 4);
  assert.equal(await ledger.totalCents('owner-1', 'default-budget'), 100);
});

test('parallel uses of one approval nonce: exactly one wins', async () => {
  const nonces = asNonceConsumer(new MemoryNonceStore());
  const wins = await Promise.all(Array.from({ length: 10 }, () => nonces.consume('nonce-0001', approval.expiresAt)));
  assert.equal(wins.filter(Boolean).length, 1);
});

test('store selection is reported truthfully, and Vercel without a database is refused', () => {
  const modes = (env: Record<string, string>) => {
    const s = createStores(env);
    return [s.ledger.mode, s.nonces.mode, s.audit.mode];
  };
  assert.deepEqual(modes({}), ['memory-ephemeral', 'memory-ephemeral', 'memory-ephemeral']);
  assert.deepEqual(modes({ SPENDPROOF_LEDGER_PATH: '/nonexistent/x.json' }), ['file', 'memory-ephemeral', 'memory-ephemeral']);
  assert.deepEqual(modes({ SPENDPROOF_DATABASE_URL: 'postgres://127.0.0.1:1/x' }), ['postgres', 'postgres', 'postgres']);
  assert.equal(sharedStoreMissing({ VERCEL: '1' }), true);
  assert.equal(sharedStoreMissing({ VERCEL: '1', SPENDPROOF_LEDGER_PATH: '/tmp/x' }), true);
  assert.equal(sharedStoreMissing({ VERCEL: '1', SPENDPROOF_DATABASE_URL: 'postgres://x' }), false);
  assert.equal(sharedStoreMissing({}), false);
});

test('an unreachable database rejects; it never falls back to memory', async () => {
  const stores = createStores({ SPENDPROOF_DATABASE_URL: 'postgres://127.0.0.1:1/x' });
  await assert.rejects(stores.ledger.reserve(req('down-1')));
  await assert.rejects(stores.nonces.consume('nonce-0001', approval.expiresAt));
  await assert.rejects(stores.audit.get(1));
});
