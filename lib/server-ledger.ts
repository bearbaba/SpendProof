import { BudgetLedger, MemoryLedgerStore, type LedgerStore } from './ledger.ts';
import { FileLedgerStore } from './ledger-file.ts';
import { MemoryNonceStore, type NonceStore } from './owner-approval.ts';
import { cents } from './policy.ts';

/**
 * Process-wide ledger + approval-nonce singletons for API routes.
 *
 * Store selection:
 * - SPENDPROOF_LEDGER_PATH set  -> JSON file store at that path. Durable
 *   only on a durable filesystem (self-host/volume). On Vercel the
 *   filesystem is ephemeral, so this does NOT give a cross-instance cap.
 * - unset                      -> in-memory, ephemeral per instance.
 * The status endpoint exposes the active mode; nothing here claims more
 * durability than the deployment actually has.
 */

let ledger: BudgetLedger | null = null;
let nonces: NonceStore | null = null;

export function serverLedger(): BudgetLedger {
  if (!ledger) {
    const path = process.env.SPENDPROOF_LEDGER_PATH;
    const store: LedgerStore = path ? new FileLedgerStore(path) : new MemoryLedgerStore();
    ledger = new BudgetLedger(store);
  }
  return ledger;
}

export function serverNonces(): NonceStore {
  if (!nonces) nonces = new MemoryNonceStore();
  return nonces;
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
