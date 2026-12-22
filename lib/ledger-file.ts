import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LedgerEntry, LedgerStore } from './ledger.ts';

/**
 * JSON-file ledger store (server-only; never import from browser code).
 *
 * Durable ONLY where the filesystem is durable: a self-hosted process or a
 * mounted volume. On Vercel/serverless the filesystem is ephemeral and
 * per-instance, so pointing SPENDPROOF_LEDGER_PATH at /tmp does NOT make
 * the cumulative cap durable across instances or deploys. For a hard
 * production cap, implement LedgerStore over an external KV/DB with atomic
 * compare-and-append and inject it instead.
 *
 * Writes are atomic (tmp file + rename) and synchronous, which serializes
 * writers inside one process. It does not lock across processes.
 */
export class FileLedgerStore implements LedgerStore {
  readonly mode = 'file';
  private path: string;
  constructor(path: string) { this.path = path; }

  load(): LedgerEntry[] {
    if (!existsSync(this.path)) return [];
    const raw = readFileSync(this.path, 'utf8');
    if (!raw.trim()) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('Ledger file is corrupt: expected a JSON array');
    return parsed as LedgerEntry[];
  }

  private save(entries: LedgerEntry[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  insert(entry: LedgerEntry): void {
    const entries = this.load();
    entries.push(entry);
    this.save(entries);
  }

  update(entry: LedgerEntry): void {
    const entries = this.load().map(e => e.idempotencyKey === entry.idempotencyKey ? entry : e);
    this.save(entries);
  }
}
