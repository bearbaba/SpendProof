import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { mintOwnerApproval } from '../../lib/owner-approval.ts';
import { PostgresLedger } from '../../lib/ledger-postgres.ts';
import { Database } from '../../lib/postgres.ts';
import { createTestDatabase } from '../integration/database.ts';

/**
 * Two real `next start` processes on one database, driven over HTTP.
 * Needs a build, TEST_DATABASE_URL and the openssl command.
 */
const APPROVAL = 'e2e-only-owner-approval-secret-0123456789';
const ACCESS = 'e2e-only-access-code';
const dir = mkdtempSync(join(tmpdir(), 'spendproof-e2e-'));
let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let site: https.Server;
const servers: ChildProcess[] = [];
const origins: string[] = [];

const freePort = () => new Promise<number>(done => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => done(port)); });
});

async function startInstance(env: Record<string, string>): Promise<string> {
  const port = await freePort();
  const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DATABASE_URL: '', VERCEL: '', ...env,
      NODE_OPTIONS: `--require=${JSON.stringify(resolve('tests/e2e/preload.cjs'))}`, NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem'),
      E2E_EVIDENCE_PORT: String((site.address() as AddressInfo).port),
      SPENDPROOF_ENABLE_LIVE_SERV: 'true', SPENDPROOF_ENABLE_COUNTERTRACE: 'false',
      SERV_REASONING_API_KEY: 'fake', SERV_MODEL: 'mock', SPENDPROOF_ACCESS_CODE: ACCESS,
      SPENDPROOF_AUDIT_SECRET: 'e2e-only-audit-secret-0123456789abcdef', SPENDPROOF_OWNER_APPROVAL_SECRET: APPROVAL,
      SPENDPROOF_MAX_SIGNED_TX_USD: '1', SPENDPROOF_CUMULATIVE_CAP_USD: '0.40',
    },
  });
  servers.push(child);
  let log = '';
  child.stderr!.on('data', chunk => { log = (log + chunk).slice(-3000); });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) break;
    if (await fetch(origin + '/api/status').then(r => r.ok, () => false)) return origin;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Server did not start: ' + log);
}

before(async () => {
  assert.ok(existsSync('.next/BUILD_ID'), 'Run npm run build first');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=evidence.example.org',
    '-addext', 'subjectAltName=DNS:evidence.example.org', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
  // Keep any CA the caller needs, e.g. for a TLS database.
  const callerCa = process.env.NODE_EXTRA_CA_CERTS;
  writeFileSync(join(dir, 'ca.pem'), readFileSync(join(dir, 'cert.pem'), 'utf8') + (callerCa ? readFileSync(callerCa, 'utf8') : ''));
  site = https.createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, (req, res) => {
    if (req.url === '/to-metadata') { res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); return; }
    res.setHeader('Content-Type', 'text/html'); res.end('0.25 USD per call');
  });
  await new Promise<void>(r => site.listen(0, '127.0.0.1', r));
  testDb = await createTestDatabase();
  // Create the tables now, so tests can also check that nothing was written.
  const db = new Database(testDb.url);
  await new PostgresLedger(db).totalCents('x', 'x');
  await db.close();
  origins.push(...await Promise.all([1, 2].map(() => startInstance({ SPENDPROOF_DATABASE_URL: testDb.url }))));
});
after(async () => {
  await Promise.all(servers.map(s => new Promise<void>(done => {
    if (s.exitCode !== null) return done();
    s.once('exit', () => done()); s.kill('SIGTERM');
  })));
  site?.closeAllConnections(); site?.close();
  await testDb?.drop();
  rmSync(dir, { recursive: true, force: true });
});

const proposal = {
  task: 'Retrieve one weather dataset for Tokyo', provider: 'Weather API', endpoint: 'https://api.example.org/current',
  evidenceUrl: 'https://evidence.example.org/pricing', amountUsd: 0.25, budgetUsd: 5, perTxUsd: 1, remainingUsd: 5,
  supportsX402: true, method: 'GET',
};
const approve = () => mintOwnerApproval(APPROVAL, {
  ownerId: 'owner-1', amountCents: 25, currency: 'USD', payee: 'api.example.org', nonce: randomUUID(),
  issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
});
async function post(origin: string, path: string, body: unknown, approval = approve()) {
  const response = await fetch(origin + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'x-spendproof-access': ACCESS, 'x-spendproof-owner-approval': approval },
  });
  return { status: response.status, json: await response.json() };
}
const analyze = (origin: string, extra = {}, approval?: string) => post(origin, '/api/analyze', { proposal, ...extra }, approval);
const spent = async () => Number((await testDb.query(
  `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM spendproof_ledger_entries WHERE state <> 'released'`))[0].total);

test('evidence that leads inside the network is blocked before any budget is used', async () => {
  for (const evidenceUrl of ['https://internal.example.org/pricing', 'https://evidence.example.org/to-metadata']) {
    const { json } = await post(origins[0], '/api/analyze', { proposal: { ...proposal, evidenceUrl } });
    assert.deepEqual([json.code, json.policy.verdict], ['EVIDENCE_ADDRESS_FORBIDDEN', 'BLOCK'], evidenceUrl);
  }
  assert.equal(await spent(), 0);
});

test('naming another owner, scope or window does not open a second budget', async () => {
  for (const claim of [{ ownerId: 'owner-2' }, { budgetScope: 'fresh' }, { budgetWindow: 'fresh' }]) {
    const { status, json } = await analyze(origins[0], claim);
    assert.deepEqual([status, json.code], [403, 'BUDGET_IDENTITY_MISMATCH']);
  }
  assert.equal(await spent(), 0);
});

test('12 parallel purchases over two servers: only what fits the cap is signed; the log detects tampering', async () => {
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => analyze(origins[i % 2])));
  const signed = results.filter(r => r.json.mode === 'serv-live');
  assert.equal(signed.length, 1, JSON.stringify(results.map(r => r.json.code ?? r.json.mode)));
  assert.equal(results.filter(r => r.json.code === 'CUMULATIVE_BUDGET_EXCEEDED').length, 11);
  assert.equal(await spent(), 25);

  const bundle = signed[0].json;
  const fetched = bundle.policy.checks.find((c: { id: string }) => c.id === 'evidence_fetch');
  assert.equal(fetched.passed, true);
  const full = { attestation: bundle.attestation, proposal, policy: bundle.policy, serv: bundle.serv, auditChain: bundle.auditChain };
  for (const origin of origins) {
    const { json } = await post(origin, '/api/verify', full);
    assert.deepEqual([json.authentic, json.auditChain], [true, 'anchored']);
  }
  const { auditChain: _omitted, ...withoutReceipt } = full;
  assert.equal((await post(origins[0], '/api/verify', withoutReceipt)).json.auditChain, 'not-provided');

  await testDb.query(`UPDATE spendproof_audit_log SET recorded_at = '2020-01-01T00:00:00.000Z'`);
  const edited = (await post(origins[1], '/api/verify', full)).json;
  assert.deepEqual([edited.authentic, edited.auditChain], [false, 'mismatch']);
  await testDb.query('DELETE FROM spendproof_audit_log');
  const removed = (await post(origins[1], '/api/verify', full)).json;
  assert.deepEqual([removed.authentic, removed.auditChain], [false, 'missing-from-log']);
});

// Fresh servers have no SERV cooldown yet, so each could sign once.
async function freshPair(env: Record<string, string> = {}) {
  await testDb.query('TRUNCATE spendproof_ledger_entries, spendproof_budget_buckets');
  return Promise.all([1, 2].map(() => startInstance({ SPENDPROOF_DATABASE_URL: testDb.url, ...env })));
}
const outcomes = (results: { json: { code?: string; mode?: string } }[]) => results.map(r => r.json.code ?? r.json.mode).sort();

test('one approval sent to both servers at once is signed once', async () => {
  const approval = approve();
  const results = await Promise.all((await freshPair()).map(o => analyze(o, {}, approval)));
  assert.deepEqual(outcomes(results), ['APPROVAL_REPLAYED', 'serv-live']);
  assert.equal(await spent(), 25);
});

test('one idempotency key sent to both servers at once is signed once', async () => {
  const results = await Promise.all((await freshPair({ SPENDPROOF_CUMULATIVE_CAP_USD: '1' })).map(o => analyze(o, { idempotencyKey: 'same-request' })));
  assert.deepEqual(outcomes(results), ['DUPLICATE_REQUEST', 'serv-live']);
  assert.equal(await spent(), 25);
});

test('after a SERV outage and a cooldown the same approval and key still work, exactly once', async () => {
  await testDb.query('TRUNCATE spendproof_ledger_entries, spendproof_budget_buckets');
  const [first, second] = await Promise.all(['1', ''].map(fails => startInstance({ SPENDPROOF_DATABASE_URL: testDb.url, E2E_SERV_FAILS: fails })));
  const approval = approve();
  const send = (origin: string, extra = {}) => post(origin, '/api/analyze',
    { proposal: { ...proposal, ...extra }, idempotencyKey: 'retry-me' }, approval);
  assert.equal((await send(first)).json.code, 'SERV_UPSTREAM');
  assert.equal((await send(first)).json.code, 'SERV_THROTTLED');
  assert.equal(await spent(), 0);
  assert.equal((await send(second, { task: 'Retrieve a different dataset for Osaka' })).json.code, 'IDEMPOTENCY_CONFLICT'); // same key, different purchase
  const retried = await send(second);
  assert.equal(retried.json.mode, 'serv-live', JSON.stringify(retried.json));
  assert.equal((await send(first)).json.code, 'APPROVAL_REPLAYED');
  assert.equal(await spent(), 25);
});

test('control: two servers without a shared database both sign, which is the bug this fixes', async () => {
  const alone = await Promise.all([1, 2].map(() => startInstance({ SPENDPROOF_DATABASE_URL: '' })));
  const results = await Promise.all(alone.map(o => analyze(o)));
  assert.equal(results.filter(r => r.json.mode === 'serv-live').length, 2); // 0.50 signed against a 0.40 cap
});

test('a server whose database is down, or that runs on Vercel without one, signs nothing', async () => {
  const [down, vercel] = await Promise.all([
    startInstance({ SPENDPROOF_DATABASE_URL: 'postgres://127.0.0.1:1/x' }), startInstance({ SPENDPROOF_DATABASE_URL: '', VERCEL: '1' }),
  ]);
  const [a, b] = await Promise.all([analyze(down), analyze(vercel)]);
  assert.deepEqual([a.status, a.json.code], [503, 'LEDGER_UNAVAILABLE']);
  assert.deepEqual([b.status, b.json.code], [503, 'LEDGER_NOT_SHARED']);
});
