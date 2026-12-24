import pg from 'pg';

/**
 * Shared Postgres access for the ledger, approval nonces and audit log
 * (server-only). Works with any Postgres, self-hosted or a hosted plan;
 * everything is transaction-scoped so transaction poolers are fine.
 *
 * Every failure rejects. Callers must treat a rejection as "not approved".
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS spendproof_budget_buckets (
  owner_id text NOT NULL, scope text NOT NULL, window_key text NOT NULL,
  PRIMARY KEY (owner_id, scope, window_key)
);
CREATE TABLE IF NOT EXISTS spendproof_ledger_entries (
  idempotency_key text PRIMARY KEY,
  owner_id text NOT NULL, scope text NOT NULL, window_key text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  request_digest text,
  state text NOT NULL CHECK (state IN ('reserved', 'committed', 'released')),
  created_at text NOT NULL, updated_at text NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  FOREIGN KEY (owner_id, scope, window_key) REFERENCES spendproof_budget_buckets
);
CREATE INDEX IF NOT EXISTS spendproof_ledger_bucket_idx
  ON spendproof_ledger_entries (owner_id, scope, window_key);
CREATE TABLE IF NOT EXISTS spendproof_approval_nonces (
  nonce text PRIMARY KEY, expires_at text NOT NULL, used_at timestamptz NOT NULL DEFAULT now(),
  holder text NOT NULL DEFAULT ''
);
-- Columns added after the first release of these tables.
ALTER TABLE spendproof_ledger_entries ADD COLUMN IF NOT EXISTS attempt integer NOT NULL DEFAULT 1;
ALTER TABLE spendproof_approval_nonces ADD COLUMN IF NOT EXISTS holder text NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS spendproof_audit_log (
  seq bigint PRIMARY KEY CHECK (seq > 0),
  prev_hash text NOT NULL UNIQUE,
  recorded_at text NOT NULL,
  record text NOT NULL,
  entry_hash text NOT NULL UNIQUE,
  mac text NOT NULL
);
`;

// Arbitrary constants naming SpendProof's advisory locks.
const SCHEMA_LOCK = 7_730_001;
export const AUDIT_LOCK = 7_730_002;

export class Database {
  private pool: pg.Pool;
  private ready: Promise<void> | null = null;

  constructor(connectionString: string, max = 5) {
    this.pool = new pg.Pool({
      connectionString, max, connectionTimeoutMillis: 5_000, query_timeout: 10_000,
      idleTimeoutMillis: 10_000, allowExitOnIdle: true,
    });
    // An idle connection dropping must not crash the server process.
    this.pool.on('error', () => {});
  }

  /** Create the tables once per process; a failed attempt is retried next time. */
  private ensureSchema(): Promise<void> {
    this.ready ??= this.run(async client => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK]);
      await client.query(SCHEMA);
    }).catch(error => { this.ready = null; throw error; });
    return this.ready;
  }

  private async run<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      // READ COMMITTED: statements after a lock wait see what the previous holder committed.
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query("SET LOCAL statement_timeout = '8s'");
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      throw failure;
    } finally {
      // After a failure, drop the connection: the server rolls back and no
      // half-finished transaction can go back into the pool.
      client.release(failure);
    }
  }

  async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    await this.ensureSchema();
    return this.run(work);
  }

  close(): Promise<void> { return this.pool.end(); }
}
