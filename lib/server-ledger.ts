import { asAsyncLedger, BudgetLedger, MemoryLedgerStore, type AsyncLedger } from './ledger.ts';
import { FileLedgerStore } from './ledger-file.ts';
import { PostgresLedger, PostgresNonces } from './ledger-postgres.ts';
import { MemoryAuditLog, PostgresAuditLog, type AuditLog } from './audit-chain.ts';
import { asNonceConsumer, MemoryNonceStore, type NonceConsumer } from './owner-approval.ts';
import { Database } from './postgres.ts';
import { cents } from './policy.ts';

/**
 * Process-wide ledger, approval nonces and audit log for the API routes.
 *
 * - SPENDPROOF_DATABASE_URL set -> all three live in Postgres and hold across
 *   instances, restarts and deploys.
 * - otherwise SPENDPROOF_LEDGER_PATH -> ledger in a JSON file (one process on
 *   a durable filesystem); nonces and audit log stay in memory.
 * - otherwise -> everything in memory, ephemeral per instance.
 *
 * The status endpoint exposes the active modes; nothing here claims more
 * durability than the deployment actually has.
 */

export type ServerStores = { ledger: AsyncLedger; nonces: NonceConsumer; audit: AuditLog };
type Env = Record<string, string | undefined>;

export function createStores(env: Env): ServerStores {
  if (env.SPENDPROOF_DATABASE_URL) {
    const db = new Database(env.SPENDPROOF_DATABASE_URL);
    return { ledger: new PostgresLedger(db), nonces: new PostgresNonces(db), audit: new PostgresAuditLog(db) };
  }
  const path = env.SPENDPROOF_LEDGER_PATH;
  return {
    ledger: asAsyncLedger(new BudgetLedger(path ? new FileLedgerStore(path) : new MemoryLedgerStore())),
    nonces: asNonceConsumer(new MemoryNonceStore()),
    audit: new MemoryAuditLog(),
  };
}

let stores: ServerStores | null = null;
export function serverStores(): ServerStores { return stores ??= createStores(process.env); }

/**
 * Vercel runs several instances with throwaway memory and disk, so without a
 * database the cap would silently not hold there. Live reviews are refused.
 */
export function sharedStoreMissing(env: Env): boolean {
  return Boolean(env.VERCEL) && !env.SPENDPROOF_DATABASE_URL;
}

export const MAX_CUMULATIVE_CAP_USD = 1000;

/**
 * Server-owned cumulative cap. Defaults to the per-purchase ceiling, so
 * split payments cannot exceed in total what one purchase may cost, unless
 * the server owner explicitly raises SPENDPROOF_CUMULATIVE_CAP_USD.
 * Invalid configuration fails closed (null).
 */
export function resolveCumulativeCapCents(raw: string | undefined, ceilingCents: number): number | null {
  if (raw === undefined || raw.trim() === '') return ceilingCents;
  const amount = cents(Number(raw));
  return amount !== null && amount <= MAX_CUMULATIVE_CAP_USD * 100 ? amount : null;
}
