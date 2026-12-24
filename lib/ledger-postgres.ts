import type pg from 'pg';
import {
  decideReservation, RESERVATION_TTL_MS, validReserveRequest,
  type AsyncLedger, type LedgerEntry, type LedgerEntryState, type ReserveRequest, type ReserveResult,
} from './ledger.ts';
import type { NonceConsumer } from './owner-approval.ts';
import type { Database } from './postgres.ts';

type Row = {
  idempotency_key: string; owner_id: string; scope: string; window_key: string;
  amount_cents: string; request_digest: string | null; state: LedgerEntryState;
  created_at: string; updated_at: string; attempt: number;
};

const toEntry = (r: Row): LedgerEntry => ({
  idempotencyKey: r.idempotency_key, ownerId: r.owner_id, scope: r.scope, windowKey: r.window_key,
  amountCents: Number(r.amount_cents), ...(r.request_digest === null ? {} : { requestDigest: r.request_digest }),
  state: r.state, createdAt: r.created_at, updatedAt: r.updated_at, attempt: r.attempt,
});

async function activeTotal(client: pg.PoolClient, bucket: string[]): Promise<number> {
  const { rows } = await client.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount_cents), 0)::text AS total FROM spendproof_ledger_entries
     WHERE owner_id = $1 AND scope = $2 AND window_key = $3 AND state <> 'released'`, bucket);
  const total = Number(rows[0].total);
  if (!Number.isSafeInteger(total)) throw new Error('Ledger total is out of range');
  return total;
}

/**
 * Cumulative ledger shared by every server instance.
 *
 * reserve() locks the budget's row, then reads the total, decides and appends
 * in the same transaction. Requests for one budget therefore run one at a
 * time across all instances, and no two can both spend the same headroom.
 *
 * A reservation abandoned by a dead process counts until RESERVATION_TTL_MS,
 * then the next reserve() on that budget drops it. commit() only succeeds on a
 * live reservation of the same attempt, so a dropped one can never be signed.
 */
export class PostgresLedger implements AsyncLedger {
  readonly mode = 'postgres';
  private db: Database;
  constructor(db: Database) { this.db = db; }

  async reserve(req: ReserveRequest): Promise<ReserveResult> {
    if (!validReserveRequest(req)) return decideReservation(req, 0, undefined);
    const bucket = [req.ownerId, req.scope, req.windowKey ?? 'lifetime'];
    return this.db.transaction(async client => {
      await client.query(
        `INSERT INTO spendproof_budget_buckets (owner_id, scope, window_key)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, bucket);
      await client.query(
        `SELECT 1 FROM spendproof_budget_buckets
         WHERE owner_id = $1 AND scope = $2 AND window_key = $3 FOR UPDATE`, bucket);
      await client.query(
        `UPDATE spendproof_ledger_entries SET state = 'released', updated_at = $4
         WHERE owner_id = $1 AND scope = $2 AND window_key = $3 AND state = 'reserved'
           AND updated_at::timestamptz < now() - $5 * interval '1 millisecond'`,
        [...bucket, new Date().toISOString(), RESERVATION_TTL_MS]);
      const existing = await client.query<Row>(
        'SELECT * FROM spendproof_ledger_entries WHERE idempotency_key = $1', [req.idempotencyKey]);
      const before = await activeTotal(client, bucket);
      const result = decideReservation(req, before, existing.rows[0] && toEntry(existing.rows[0]));
      if (result.status !== 'RESERVED') return result;
      const e = result.entry!;
      const inserted = await client.query(
        `INSERT INTO spendproof_ledger_entries
           (idempotency_key, owner_id, scope, window_key, amount_cents, request_digest, state, created_at, updated_at, attempt)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (idempotency_key) DO UPDATE SET state = 'reserved', updated_at = EXCLUDED.updated_at, attempt = EXCLUDED.attempt
           WHERE spendproof_ledger_entries.state = 'released' AND spendproof_ledger_entries.attempt = EXCLUDED.attempt - 1`,
        [e.idempotencyKey, e.ownerId, e.scope, e.windowKey, e.amountCents, e.requestDigest ?? null,
          e.state, e.createdAt, e.updatedAt, e.attempt]);
      if (inserted.rowCount === 1) return result;
      // The bucket lock does not cover other buckets: one of them just took this key.
      return { status: 'BLOCKED', reasonCode: 'IDEMPOTENCY_CONFLICT', capCents: req.capCents,
        committedBeforeCents: before, committedAfterCents: before,
        remainingAfterCents: Math.max(0, req.capCents - before) };
    });
  }

  private transition(key: string, to: LedgerEntryState, from: LedgerEntryState[], attempt: number): Promise<boolean> {
    return this.db.transaction(async client => (await client.query(
      `UPDATE spendproof_ledger_entries SET state = $2, updated_at = $3
       WHERE idempotency_key = $1 AND state = ANY($4) AND attempt = $5`,
      [key, to, new Date().toISOString(), from, attempt])).rowCount === 1);
  }

  commit(key: string, attempt = 1): Promise<boolean> { return this.transition(key, 'committed', ['reserved', 'committed'], attempt); }
  /** Committed entries stay. */
  release(key: string, attempt = 1): Promise<boolean> { return this.transition(key, 'released', ['reserved'], attempt); }

  totalCents(ownerId: string, scope: string, windowKey = 'lifetime'): Promise<number> {
    return this.db.transaction(client => activeTotal(client, [ownerId, scope, windowKey]));
  }
}

/** The primary key makes "first use wins" hold across instances. */
export class PostgresNonces implements NonceConsumer {
  readonly mode = 'postgres';
  private db: Database;
  constructor(db: Database) { this.db = db; }
  consume(nonce: string, expiresAt: string, holder = ''): Promise<boolean> {
    return this.db.transaction(async client => (await client.query(
      'INSERT INTO spendproof_approval_nonces (nonce, expires_at, holder) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [nonce, expiresAt, holder])).rowCount === 1);
  }
  restore(nonce: string, holder: string): Promise<boolean> {
    return this.db.transaction(async client => (await client.query(
      'DELETE FROM spendproof_approval_nonces WHERE nonce = $1 AND holder = $2', [nonce, holder])).rowCount === 1);
  }
}
