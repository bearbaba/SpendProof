import type { Decision } from './policy.ts';

/**
 * Cumulative budget ledger.
 *
 * The per-request policy checks in policy.ts cannot see split payments:
 * three requests of 250c each pass a 500c budget one at a time. This ledger
 * records every amount the gate lets through (reserved, then committed) per
 * owner + budget scope + window, so the third split request is hard-BLOCKed
 * with reason code CUMULATIVE_BUDGET_EXCEEDED.
 *
 * Durability is the store's job, not this module's claim:
 * - MemoryLedgerStore is process-local and ephemeral. On serverless
 *   platforms (e.g. Vercel) each instance has its own memory, so the cap is
 *   only as strong as one warm instance. The status endpoint reports this
 *   mode honestly as "memory-ephemeral".
 * - FileLedgerStore (lib/ledger-file.ts) persists to a JSON file. That is
 *   durable only where the filesystem is durable (self-hosted / volume),
 *   NOT on Vercel's ephemeral filesystem.
 * - A production deployment that needs a hard cross-instance cap must plug
 *   in an external KV/DB store implementing LedgerStore with atomic
 *   compare-and-append semantics. The interface is intentionally small.
 */

export type LedgerEntryState = 'reserved' | 'committed' | 'released';

export type LedgerEntry = {
  idempotencyKey: string;
  ownerId: string;
  scope: string;
  windowKey: string;
  amountCents: number;
  state: LedgerEntryState;
  createdAt: string;
  updatedAt: string;
};

export interface LedgerStore {
  /** All entries ever recorded (any state). */
  load(): LedgerEntry[];
  /** Insert a new entry. Callers guarantee the idempotency key is new. */
  insert(entry: LedgerEntry): void;
  /** Replace the entry with the same idempotency key. */
  update(entry: LedgerEntry): void;
  readonly mode: string;
}

export class MemoryLedgerStore implements LedgerStore {
  readonly mode = 'memory-ephemeral';
  private entries: LedgerEntry[] = [];
  load(): LedgerEntry[] { return this.entries.map(e => ({ ...e })); }
  insert(entry: LedgerEntry): void { this.entries.push({ ...entry }); }
  update(entry: LedgerEntry): void {
    const i = this.entries.findIndex(e => e.idempotencyKey === entry.idempotencyKey);
    if (i >= 0) this.entries[i] = { ...entry };
  }
}

export type ReserveRequest = {
  ownerId: string;
  scope: string;
  /** Budget window, e.g. '2026-12-22' for a daily cap. Default 'lifetime'. */
  windowKey?: string;
  capCents: number;
  amountCents: number;
  idempotencyKey: string;
  now?: string;
};

export type ReserveResult = {
  status: 'RESERVED' | 'DUPLICATE' | 'BLOCKED';
  reasonCode?: 'CUMULATIVE_BUDGET_EXCEEDED' | 'IDEMPOTENCY_CONFLICT' | 'INVALID_LEDGER_REQUEST';
  capCents: number;
  /** Reserved+committed total for owner+scope+window before this request. */
  committedBeforeCents: number;
  /** Total after this request (unchanged when BLOCKED or DUPLICATE). */
  committedAfterCents: number;
  remainingAfterCents: number;
  entry?: LedgerEntry;
};

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class BudgetLedger {
  private store: LedgerStore;
  constructor(store: LedgerStore) { this.store = store; }

  get mode(): string { return this.store.mode; }

  private activeTotal(ownerId: string, scope: string, windowKey: string): number {
    return this.store.load()
      .filter(e => e.ownerId === ownerId && e.scope === scope && e.windowKey === windowKey && e.state !== 'released')
      .reduce((sum, e) => sum + e.amountCents, 0);
  }

  /**
   * Reserve amountCents against the cumulative cap. A reservation counts
   * toward the cap immediately, so sequential split payments accumulate
   * even before any of them is committed. Release it if a later gate
   * blocks; commit it when the review completes.
   */
  reserve(req: ReserveRequest): ReserveResult {
    const windowKey = req.windowKey ?? 'lifetime';
    const now = req.now ?? new Date().toISOString();
    const invalid = !ID_RE.test(req.ownerId) || !ID_RE.test(req.scope) || !ID_RE.test(windowKey) ||
      !ID_RE.test(req.idempotencyKey) ||
      !Number.isSafeInteger(req.capCents) || req.capCents <= 0 ||
      !Number.isSafeInteger(req.amountCents) || req.amountCents <= 0;
    const before = invalid ? 0 : this.activeTotal(req.ownerId, req.scope, windowKey);
    if (invalid) {
      return { status: 'BLOCKED', reasonCode: 'INVALID_LEDGER_REQUEST', capCents: req.capCents,
        committedBeforeCents: before, committedAfterCents: before,
        remainingAfterCents: Math.max(0, req.capCents - before) };
    }
    const existing = this.store.load().find(e => e.idempotencyKey === req.idempotencyKey);
    if (existing) {
      const sameRequest = existing.ownerId === req.ownerId && existing.scope === req.scope &&
        existing.windowKey === windowKey && existing.amountCents === req.amountCents &&
        existing.state !== 'released';
      if (sameRequest) {
        // Replay of the same request: never double-count.
        return { status: 'DUPLICATE', capCents: req.capCents,
          committedBeforeCents: before, committedAfterCents: before,
          remainingAfterCents: Math.max(0, req.capCents - before), entry: existing };
      }
      return { status: 'BLOCKED', reasonCode: 'IDEMPOTENCY_CONFLICT', capCents: req.capCents,
        committedBeforeCents: before, committedAfterCents: before,
        remainingAfterCents: Math.max(0, req.capCents - before) };
    }
    if (before + req.amountCents > req.capCents) {
      return { status: 'BLOCKED', reasonCode: 'CUMULATIVE_BUDGET_EXCEEDED', capCents: req.capCents,
        committedBeforeCents: before, committedAfterCents: before,
        remainingAfterCents: Math.max(0, req.capCents - before) };
    }
    const entry: LedgerEntry = {
      idempotencyKey: req.idempotencyKey, ownerId: req.ownerId, scope: req.scope,
      windowKey, amountCents: req.amountCents, state: 'reserved',
      createdAt: now, updatedAt: now,
    };
    this.store.insert(entry);
    return { status: 'RESERVED', capCents: req.capCents,
      committedBeforeCents: before, committedAfterCents: before + req.amountCents,
      remainingAfterCents: req.capCents - before - req.amountCents, entry };
  }

  private transition(idempotencyKey: string, state: LedgerEntryState, now?: string): boolean {
    const entry = this.store.load().find(e => e.idempotencyKey === idempotencyKey);
    if (!entry || entry.state === 'released') return false;
    if (entry.state === state) return true;
    this.store.update({ ...entry, state, updatedAt: now ?? new Date().toISOString() });
    return true;
  }

  commit(idempotencyKey: string, now?: string): boolean {
    return this.transition(idempotencyKey, 'committed', now);
  }

  /** Free a reservation after a downstream gate blocks. Committed entries stay. */
  release(idempotencyKey: string, now?: string): boolean {
    const entry = this.store.load().find(e => e.idempotencyKey === idempotencyKey);
    if (!entry || entry.state !== 'reserved') return false;
    return this.transition(idempotencyKey, 'released', now);
  }

  totalCents(ownerId: string, scope: string, windowKey = 'lifetime'): number {
    return this.activeTotal(ownerId, scope, windowKey);
  }
}

/** Attach the cumulative-budget outcome to a policy decision as a check. */
export function applyLedgerCheck(decision: Decision, result: ReserveResult, ledgerMode: string): Decision {
  const passed = result.status !== 'BLOCKED';
  const check = {
    id: 'cumulative_budget',
    title: 'Cumulative budget ledger (split-payment guard)',
    detail: passed
      ? `Reserved+committed ${result.committedAfterCents}c of ${result.capCents}c cap for this owner/scope/window; ${result.remainingAfterCents}c remains. Ledger store: ${ledgerMode}.`
      : `BLOCK ${result.reasonCode}: reserved+committed ${result.committedBeforeCents}c + this request exceeds the ${result.capCents}c cumulative cap for this owner/scope/window. Ledger store: ${ledgerMode}.`,
    passed,
  };
  const reasons = passed ? decision.reasons : [...decision.reasons, check.title];
  return {
    ...decision,
    checks: [...decision.checks, check],
    reasons,
    verdict: reasons.length > 0 ? 'BLOCK' : decision.verdict,
  };
}
