import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetLedger, MemoryLedgerStore, applyLedgerCheck } from '../lib/ledger.ts';
import { FileLedgerStore } from '../lib/ledger-file.ts';
import { evaluate, type Proposal } from '../lib/policy.ts';

const req = (amountCents: number, key: string, extra = {}) => ({
  ownerId: 'owner-1', scope: 'task-budget', capCents: 500, amountCents, idempotencyKey: key, ...extra,
});

test('split payments accumulate: 250+250 pass a 500 cap, the third 250 hard-BLOCKs', () => {
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  assert.equal(ledger.reserve(req(250, 'split-1')).status, 'RESERVED');
  assert.equal(ledger.reserve(req(250, 'split-2')).status, 'RESERVED');
  const third = ledger.reserve(req(250, 'split-3'));
  assert.equal(third.status, 'BLOCKED');
  assert.equal(third.reasonCode, 'CUMULATIVE_BUDGET_EXCEEDED');
  assert.equal(third.committedBeforeCents, 500);
  assert.equal(third.remainingAfterCents, 0);
  assert.equal(ledger.totalCents('owner-1', 'task-budget'), 500);
});

test('each split request alone is under cap, so only the ledger catches it', () => {
  const proposal: Proposal = {
    task: 'Retrieve one weather dataset for Tokyo', provider: 'Weather API',
    endpoint: 'https://api.weather.example.org/current', evidenceUrl: 'https://weather.example.org/pricing',
    amountUsd: 2.5, budgetUsd: 5, perTxUsd: 5, remainingUsd: 5, supportsX402: true, method: 'GET',
  };
  assert.equal(evaluate(proposal).verdict, 'REVIEW'); // per-request policy cannot see the split
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  ledger.reserve(req(250, 'a-1')); ledger.reserve(req(250, 'a-2'));
  const blocked = applyLedgerCheck(evaluate(proposal), ledger.reserve(req(250, 'a-3')), ledger.mode);
  assert.equal(blocked.verdict, 'BLOCK');
  assert.equal(blocked.checks.at(-1)?.id, 'cumulative_budget');
  assert.equal(blocked.checks.at(-1)?.passed, false);
  assert.match(blocked.checks.at(-1)?.detail ?? '', /CUMULATIVE_BUDGET_EXCEEDED/);
});

test('replayed duplicate request does not double-count', () => {
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  assert.equal(ledger.reserve(req(250, 'dup-1')).status, 'RESERVED');
  const replay = ledger.reserve(req(250, 'dup-1'));
  assert.equal(replay.status, 'DUPLICATE');
  assert.equal(ledger.totalCents('owner-1', 'task-budget'), 250);
  // The freed headroom is real: one more distinct 250 fits, then cap is full.
  assert.equal(ledger.reserve(req(250, 'dup-2')).status, 'RESERVED');
  assert.equal(ledger.reserve(req(1, 'dup-3')).status, 'BLOCKED');
});

test('same idempotency key with a different amount is a conflict, not a free pass', () => {
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  ledger.reserve(req(100, 'conflict-1'));
  const conflict = ledger.reserve(req(400, 'conflict-1'));
  assert.equal(conflict.status, 'BLOCKED');
  assert.equal(conflict.reasonCode, 'IDEMPOTENCY_CONFLICT');
  assert.equal(ledger.totalCents('owner-1', 'task-budget'), 100);
});

test('sequential commits accumulate and committed amounts cannot be released', () => {
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  for (const [i, amount] of [100, 150, 200].entries()) {
    assert.equal(ledger.reserve(req(amount, `seq-${i}`)).status, 'RESERVED');
    assert.equal(ledger.commit(`seq-${i}`), true);
  }
  assert.equal(ledger.totalCents('owner-1', 'task-budget'), 450);
  assert.equal(ledger.release('seq-0'), false);
  assert.equal(ledger.reserve(req(51, 'seq-over')).status, 'BLOCKED');
  assert.equal(ledger.reserve(req(50, 'seq-exact')).status, 'RESERVED');
});

test('releasing a reservation after a downstream block frees the budget', () => {
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  ledger.reserve(req(500, 'rel-1'));
  assert.equal(ledger.reserve(req(1, 'rel-2')).status, 'BLOCKED');
  assert.equal(ledger.release('rel-1'), true);
  assert.equal(ledger.reserve(req(500, 'rel-3')).status, 'RESERVED');
});

test('owners, scopes and windows are independent budgets', () => {
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  ledger.reserve(req(500, 'iso-1'));
  assert.equal(ledger.reserve(req(500, 'iso-2', { ownerId: 'owner-2' })).status, 'RESERVED');
  assert.equal(ledger.reserve(req(500, 'iso-3', { scope: 'other-task' })).status, 'RESERVED');
  assert.equal(ledger.reserve(req(500, 'iso-4', { windowKey: '2026-12-23' })).status, 'RESERVED');
  assert.equal(ledger.reserve(req(1, 'iso-5')).status, 'BLOCKED');
});

test('invalid ledger requests fail closed', () => {
  const ledger = new BudgetLedger(new MemoryLedgerStore());
  for (const bad of [req(0, 'bad-1'), req(-5, 'bad-2'), req(10.5, 'bad-3'),
    { ...req(10, 'bad-4'), capCents: 0 }, { ...req(10, 'bad-5'), ownerId: 'has space' },
    { ...req(10, 'bad-6'), idempotencyKey: '' }]) {
    const r = ledger.reserve(bad);
    assert.equal(r.status, 'BLOCKED');
    assert.equal(r.reasonCode, 'INVALID_LEDGER_REQUEST');
  }
  assert.equal(ledger.totalCents('owner-1', 'task-budget'), 0);
});

test('file store persists the cumulative total across ledger instances', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spendproof-ledger-'));
  try {
    const path = join(dir, 'ledger.json');
    const first = new BudgetLedger(new FileLedgerStore(path));
    first.reserve(req(250, 'file-1'));
    first.commit('file-1');
    const second = new BudgetLedger(new FileLedgerStore(path));
    assert.equal(second.totalCents('owner-1', 'task-budget'), 250);
    assert.equal(second.reserve(req(250, 'file-1')).status, 'DUPLICATE');
    assert.equal(second.reserve(req(251, 'file-2')).status, 'BLOCKED');
    assert.equal(second.mode, 'file');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
