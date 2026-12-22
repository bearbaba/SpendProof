import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryNonceStore, mintOwnerApproval, payeeOf, verifyOwnerApproval } from '../lib/owner-approval.ts';
import { credentialParamInQuery, secretMatches } from '../lib/request-auth.ts';

const SECRET = 'test-owner-approval-secret-0123456789abcdef';
const NOW = new Date('2026-12-22T03:00:00Z');
const payload = {
  ownerId: 'owner-1', amountCents: 25, currency: 'USD' as const,
  payee: 'api.weather.example.org', nonce: 'nonce-0001',
  issuedAt: '2026-12-22T02:55:00Z', expiresAt: '2026-12-22T03:10:00Z',
};
const expected = { amountCents: 25, currency: 'USD' as const, payee: 'api.weather.example.org' };

test('a correctly signed, in-date, matching approval verifies once', () => {
  const nonces = new MemoryNonceStore();
  const token = mintOwnerApproval(SECRET, payload);
  const verdict = verifyOwnerApproval(SECRET, token, expected, nonces, NOW);
  assert.equal(verdict.ok, true);
});

test('self-declared approval (boolean / plain text) is rejected', () => {
  const nonces = new MemoryNonceStore();
  for (const fake of ['true', 'owner-authorized', '', null, undefined]) {
    assert.equal(verifyOwnerApproval(SECRET, fake, expected, nonces, NOW).ok, false, String(fake));
  }
});

test('tampered amount or payee fails the signature check', () => {
  const nonces = new MemoryNonceStore();
  const token = mintOwnerApproval(SECRET, payload);
  const [body, sig] = token.split('.');
  const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  decoded.amountCents = 10000;
  const tampered = Buffer.from(JSON.stringify(decoded)).toString('base64url') + '.' + sig;
  const verdict = verifyOwnerApproval(SECRET, tampered, { ...expected, amountCents: 10000 }, nonces, NOW);
  assert.deepEqual(verdict, { ok: false, reasonCode: 'APPROVAL_BAD_SIGNATURE' });
});

test('approval minted with another secret is rejected', () => {
  const nonces = new MemoryNonceStore();
  const token = mintOwnerApproval('attacker-secret-0123456789abcdefghij', payload);
  assert.deepEqual(verifyOwnerApproval(SECRET, token, expected, nonces, NOW),
    { ok: false, reasonCode: 'APPROVAL_BAD_SIGNATURE' });
});

test('expired approval fails closed', () => {
  const nonces = new MemoryNonceStore();
  const token = mintOwnerApproval(SECRET, { ...payload, nonce: 'nonce-expired', expiresAt: '2026-12-22T02:59:00Z' });
  assert.deepEqual(verifyOwnerApproval(SECRET, token, expected, nonces, NOW),
    { ok: false, reasonCode: 'APPROVAL_EXPIRED' });
});

test('approval for a different amount or payee does not authorize this purchase', () => {
  const nonces = new MemoryNonceStore();
  const token = mintOwnerApproval(SECRET, { ...payload, nonce: 'nonce-mismatch' });
  assert.deepEqual(verifyOwnerApproval(SECRET, token, { ...expected, amountCents: 26 }, nonces, NOW),
    { ok: false, reasonCode: 'APPROVAL_MISMATCH' });
  assert.deepEqual(verifyOwnerApproval(SECRET, token, { ...expected, payee: 'evil.example.org' }, nonces, NOW),
    { ok: false, reasonCode: 'APPROVAL_MISMATCH' });
});

test('replayed approval nonce is rejected the second time', () => {
  const nonces = new MemoryNonceStore();
  const token = mintOwnerApproval(SECRET, { ...payload, nonce: 'nonce-replay' });
  assert.equal(verifyOwnerApproval(SECRET, token, expected, nonces, NOW).ok, true);
  assert.deepEqual(verifyOwnerApproval(SECRET, token, expected, nonces, NOW),
    { ok: false, reasonCode: 'APPROVAL_REPLAYED' });
});

test('missing or short server secret fails closed, never open', () => {
  const nonces = new MemoryNonceStore();
  const token = mintOwnerApproval(SECRET, payload);
  assert.deepEqual(verifyOwnerApproval(undefined, token, expected, nonces, NOW),
    { ok: false, reasonCode: 'APPROVAL_NOT_CONFIGURED' });
  assert.deepEqual(verifyOwnerApproval('short', token, expected, nonces, NOW),
    { ok: false, reasonCode: 'APPROVAL_NOT_CONFIGURED' });
  assert.throws(() => mintOwnerApproval('short', payload));
});

test('payee binding is the endpoint host', () => {
  assert.equal(payeeOf('https://api.weather.example.org/current?x=1'), 'api.weather.example.org');
  assert.equal(payeeOf('not a url'), null);
});

test('credentials in the URL query string are detected and rejected by name', () => {
  for (const url of [
    'https://spendproof.example/api/analyze?api_key=abc',
    'https://spendproof.example/api/analyze?access_code=abc',
    'https://spendproof.example/api/analyze?token=abc&x=1',
    'https://spendproof.example/api/verify?secret=abc',
  ]) assert.notEqual(credentialParamInQuery(url), null, url);
  assert.equal(credentialParamInQuery('https://spendproof.example/api/analyze'), null);
  assert.equal(credentialParamInQuery('https://spendproof.example/api/analyze?case=split'), null);
});

test('header secret comparison is exact', () => {
  assert.equal(secretMatches('correct-code', 'correct-code'), true);
  assert.equal(secretMatches('correct-code', 'wrong-code'), false);
  assert.equal(secretMatches('', 'correct-code'), false);
});
