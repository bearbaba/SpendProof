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
 * - PostgresLedger (lib/ledger-postgres.ts) is the hard cross-instance cap:
 *   the read-check-append runs in one database transaction under a row lock.
 *
 * decideReservation() is the single rule all of them share.
 */

export type LedgerEntryState = 'reserved' | 'committed' | 'released';

export type LedgerEntry = {
  idempotencyKey: string;
  ownerId: string;
  scope: string;
  windowKey: string;
  amountCents: number;
  /** Digest of the exact purchase, so one key cannot cover two purchases. */
  requestDigest?: string;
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
  /** Digest of the exact purchase. A reused key with another digest is a conflict. */
  requestDigest?: string;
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

export function validReserveRequest(req: ReserveRequest): boolean {
  return ID_RE.test(req.ownerId) && ID_RE.test(req.scope) && ID_RE.test(req.windowKey ?? 'lifetime') &&
    ID_RE.test(req.idempotencyKey) &&
    (req.requestDigest === undefined || /^[a-f0-9]{64}$/.test(req.requestDigest)) &&
    Number.isSafeInteger(req.capCents) && req.capCents > 0 &&
    Number.isSafeInteger(req.amountCents) && req.amountCents > 0;
}

/**
 * The reservation rule, free of I/O. The caller must make sure `before` and
 * `existing` cannot change until the returned entry (if any) is stored.
 */
export function decideReservation(
  req: ReserveRequest, before: number, existing: LedgerEntry | undefined,
): ReserveResult {
  const windowKey = req.windowKey ?? 'lifetime';
  const unchanged = { capCents: req.capCents, committedBeforeCents: before, committedAfterCents: before,
    remainingAfterCents: Math.max(0, req.capCents - before) };
  if (!validReserveRequest(req)) return { status: 'BLOCKED', reasonCode: 'INVALID_LEDGER_REQUEST', ...unchanged };
  if (existing) {
    const sameRequest = existing.ownerId === req.ownerId && existing.scope === req.scope &&
      existing.windowKey === windowKey && existing.amountCents === req.amountCents &&
      existing.requestDigest === req.requestDigest && existing.state !== 'released';
    // Replay of the same request: never double-count.
    return sameRequest ? { status: 'DUPLICATE', ...unchanged, entry: existing }
      : { status: 'BLOCKED', reasonCode: 'IDEMPOTENCY_CONFLICT', ...unchanged };
  }
  if (before + req.amountCents > req.capCents) {
    return { status: 'BLOCKED', reasonCode: 'CUMULATIVE_BUDGET_EXCEEDED', ...unchanged };
  }
  const now = req.now ?? new Date().toISOString();
  return { status: 'RESERVED', capCents: req.capCents,
    committedBeforeCents: before, committedAfterCents: before + req.amountCents,
    remainingAfterCents: req.capCents - before - req.amountCents,
    entry: {
      idempotencyKey: req.idempotencyKey, ownerId: req.ownerId, scope: req.scope,
      windowKey, amountCents: req.amountCents,
      ...(req.requestDigest === undefined ? {} : { requestDigest: req.requestDigest }),
      state: 'reserved', createdAt: now, updatedAt: now,
    } };
}

/** What the API routes use. Every method may reject; callers must fail closed. */
export interface AsyncLedger {
  readonly mode: string;
  reserve(req: ReserveRequest): Promise<ReserveResult>;
  commit(idempotencyKey: string): Promise<boolean>;
  release(idempotencyKey: string): Promise<boolean>;
  totalCents(ownerId: string, scope: string, windowKey?: string): Promise<number>;
}

/** Each call runs to completion synchronously, so it is atomic within one process only. */
export function asAsyncLedger(ledger: BudgetLedger): AsyncLedger {
  return {
    mode: ledger.mode,
    reserve: async req => ledger.reserve(req),
    commit: async key => ledger.commit(key),
    release: async key => ledger.release(key),
    totalCents: async (ownerId, scope, windowKey) => ledger.totalCents(ownerId, scope, windowKey),
  };
}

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
    const valid = validReserveRequest(req);
    const before = valid ? this.activeTotal(req.ownerId, req.scope, req.windowKey ?? 'lifetime') : 0;
    const existing = valid ? this.store.load().find(e => e.idempotencyKey === req.idempotencyKey) : undefined;
    const result = decideReservation(req, before, existing);
    if (result.status === 'RESERVED') this.store.insert(result.entry!);
    return result;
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
