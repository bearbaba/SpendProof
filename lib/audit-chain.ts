import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { AUDIT_LOCK, type Database } from './postgres.ts';

/**
 * Append-only, hash-chained log of signed decisions.
 *
 * entryHash = SHA-256 over (version, seq, prevHash, recordedAt, record), so
 * editing, deleting, inserting or reordering an entry breaks every later link.
 * That check needs no secret. mac = HMAC(audit secret, entryHash), so someone
 * who can write to the database but lacks the secret cannot rebuild the chain
 * after an edit.
 *
 * What a chain alone cannot show is a cut-off tail, or a rewrite by someone who
 * holds the secret. Both are caught by any receipt (seq + entryHash) kept
 * outside the database: pass it as `expected` to verifyChain.
 */

const VERSION = 'SPENDPROOF_AUDIT_CHAIN_V1';
export const GENESIS_HASH = '0'.repeat(64);

export type AuditRecord = {
  kind: 'signed-decision';
  attestationDigest: string;
  requestDigest: string;
  policyDigest: string;
  assessmentDigest: string;
};

export type AuditEntry = {
  seq: number;
  prevHash: string;
  recordedAt: string;
  /** JSON text of an AuditRecord, stored byte for byte as it was hashed. */
  record: string;
  entryHash: string;
  mac: string;
};

export type AuditAnchor = { seq: number; entryHash: string };

export type ChainProblem = {
  seq: number;
  problem: 'BAD_SEQUENCE' | 'BROKEN_LINK' | 'ALTERED_ENTRY' | 'BAD_MAC' | 'ANCHOR_MISSING' | 'ANCHOR_MISMATCH';
};

export type ChainReport = { ok: boolean; length: number; headHash: string; problems: ChainProblem[] };

type HashedFields = Pick<AuditEntry, 'seq' | 'prevHash' | 'recordedAt' | 'record'>;

export function auditEntryHash(e: HashedFields): string {
  return createHash('sha256').update(JSON.stringify([VERSION, e.seq, e.prevHash, e.recordedAt, e.record])).digest('hex');
}

function auditMac(secret: string, entryHash: string): string {
  return createHmac('sha256', secret).update(`${VERSION}|${entryHash}`).digest('hex');
}

function macMatches(secret: string, entry: AuditEntry): boolean {
  if (!/^[a-f0-9]{64}$/.test(entry.mac)) return false;
  return timingSafeEqual(Buffer.from(entry.mac, 'hex'), Buffer.from(auditMac(secret, entry.entryHash), 'hex'));
}

/** Entry is internally consistent and was written by a holder of the secret. */
export function auditEntryValid(secret: string, e: AuditEntry): boolean {
  return auditEntryHash(e) === e.entryHash && macMatches(secret, e);
}

export function nextAuditEntry(
  secret: string, last: AuditEntry | undefined, record: AuditRecord, recordedAt = new Date().toISOString(),
): AuditEntry {
  if (secret.length < 32) throw new Error('Audit signing secret must contain at least 32 characters');
  // Never extend a tail that was edited: that would bury the evidence.
  if (last && !auditEntryValid(secret, last)) throw new Error('AUDIT_CHAIN_BROKEN: the last log entry does not verify');
  const fields = { seq: (last?.seq ?? 0) + 1, prevHash: last?.entryHash ?? GENESIS_HASH, recordedAt, record: JSON.stringify(record) };
  const entryHash = auditEntryHash(fields);
  return { ...fields, entryHash, mac: auditMac(secret, entryHash) };
}

/**
 * Verify a whole log. Omit the secret to check hashes and links only.
 * `expected` are receipts kept elsewhere that must still be in the log.
 */
export function verifyChain(
  entries: AuditEntry[], options: { secret?: string; expected?: AuditAnchor[] } = {},
): ChainReport {
  const problems: ChainProblem[] = [];
  let prevHash = GENESIS_HASH;
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) problems.push({ seq: e.seq, problem: 'BAD_SEQUENCE' });
    if (e.prevHash !== prevHash) problems.push({ seq: e.seq, problem: 'BROKEN_LINK' });
    if (auditEntryHash(e) !== e.entryHash) problems.push({ seq: e.seq, problem: 'ALTERED_ENTRY' });
    if (options.secret !== undefined && !macMatches(options.secret, e)) problems.push({ seq: e.seq, problem: 'BAD_MAC' });
    prevHash = e.entryHash;
  });
  for (const anchor of options.expected ?? []) {
    const found = entries.find(e => e.seq === anchor.seq);
    if (!found) problems.push({ seq: anchor.seq, problem: 'ANCHOR_MISSING' });
    else if (found.entryHash !== anchor.entryHash) problems.push({ seq: anchor.seq, problem: 'ANCHOR_MISMATCH' });
  }
  return { ok: problems.length === 0, length: entries.length, headHash: prevHash, problems };
}

export interface AuditLog {
  readonly mode: string;
  /** Whether an entry missing from this log means it was removed. */
  readonly durable: boolean;
  append(secret: string, record: AuditRecord): Promise<AuditEntry>;
  get(seq: number): Promise<AuditEntry | undefined>;
  all(): Promise<AuditEntry[]>;
}

export class MemoryAuditLog implements AuditLog {
  readonly mode = 'memory-ephemeral';
  readonly durable = false;
  private entries: AuditEntry[] = [];
  async append(secret: string, record: AuditRecord): Promise<AuditEntry> {
    const entry = nextAuditEntry(secret, this.entries.at(-1), record);
    this.entries.push(entry);
    return { ...entry };
  }
  async get(seq: number): Promise<AuditEntry | undefined> { return this.entries[seq - 1] && { ...this.entries[seq - 1] }; }
  async all(): Promise<AuditEntry[]> { return this.entries.map(e => ({ ...e })); }
}

type Row = { seq: string; prev_hash: string; recorded_at: string; record: string; entry_hash: string; mac: string };
const toEntry = (r: Row): AuditEntry => ({
  seq: Number(r.seq), prevHash: r.prev_hash, recordedAt: r.recorded_at, record: r.record, entryHash: r.entry_hash, mac: r.mac,
});

export class PostgresAuditLog implements AuditLog {
  readonly mode = 'postgres';
  readonly durable = true;
  private db: Database;
  constructor(db: Database) { this.db = db; }

  append(secret: string, record: AuditRecord): Promise<AuditEntry> {
    return this.db.transaction(async client => {
      // One writer at a time across instances, so the chain cannot fork.
      await client.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_LOCK]);
      const { rows } = await client.query<Row>('SELECT * FROM spendproof_audit_log ORDER BY seq DESC LIMIT 1');
      const e = nextAuditEntry(secret, rows[0] && toEntry(rows[0]), record);
      await client.query(
        `INSERT INTO spendproof_audit_log (seq, prev_hash, recorded_at, record, entry_hash, mac)
         VALUES ($1, $2, $3, $4, $5, $6)`, [e.seq, e.prevHash, e.recordedAt, e.record, e.entryHash, e.mac]);
      return e;
    });
  }

  get(seq: number): Promise<AuditEntry | undefined> {
    return this.db.transaction(async client => {
      const { rows } = await client.query<Row>('SELECT * FROM spendproof_audit_log WHERE seq = $1', [seq]);
      return rows[0] && toEntry(rows[0]);
    });
  }

  all(): Promise<AuditEntry[]> {
    return this.db.transaction(async client =>
      (await client.query<Row>('SELECT * FROM spendproof_audit_log ORDER BY seq')).rows.map(toEntry));
  }
}

export type AnchorStatus =
  | 'not-provided'      // the bundle carries no receipt: nothing is claimed about the log
  | 'anchored'          // receipt is genuine and the log still holds the same entry
  | 'receipt-only'      // receipt is genuine, but this server's log is not durable
  | 'missing-from-log'  // receipt is genuine, but the durable log lost the entry
  | 'mismatch';         // receipt forged, for another decision, or the log entry was edited

function parseEntry(value: unknown): AuditEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { seq, prevHash, recordedAt, record, entryHash, mac } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(seq) || (seq as number) < 1) return null;
  if (![prevHash, recordedAt, record, entryHash, mac].every(x => typeof x === 'string')) return null;
  return { seq, prevHash, recordedAt, record, entryHash, mac } as AuditEntry;
}

/** Check one receipt against the decision it came with and against the log. */
export async function checkAnchor(
  secret: string, receipt: unknown, attestationDigest: string, log: AuditLog,
): Promise<AnchorStatus> {
  if (receipt === undefined || receipt === null) return 'not-provided';
  const entry = parseEntry(receipt);
  if (!entry || !auditEntryValid(secret, entry)) return 'mismatch';
  if ((JSON.parse(entry.record) as AuditRecord).attestationDigest !== attestationDigest) return 'mismatch';
  const stored = await log.get(entry.seq);
  if (!stored) return log.durable ? 'missing-from-log' : 'receipt-only';
  if (stored.entryHash === entry.entryHash && auditEntryValid(secret, stored)) return 'anchored';
  // A restarted in-memory log reuses sequence numbers; that is not tampering.
  return log.durable ? 'mismatch' : 'receipt-only';
}
