import { PostgresAuditLog, verifyChain } from '../lib/audit-chain.ts';
import { Database } from '../lib/postgres.ts';

// Verify the whole audit log. Exits 1 if anything was altered, removed or reordered.
//
//   SPENDPROOF_DATABASE_URL=... [SPENDPROOF_AUDIT_SECRET=...] npm run audit:verify -- [--expect <seq>:<entryHash>]...
//
// --expect takes a receipt kept outside the database (auditChain.seq and
// auditChain.entryHash of any signed review, or a head printed by an earlier
// run). It is the only way to notice that the newest entries were cut off.

const url = process.env.SPENDPROOF_DATABASE_URL;
const secret = process.env.SPENDPROOF_AUDIT_SECRET || undefined;
const args = process.argv.slice(2);
const expected = [];
let usable = args.length % 2 === 0;
for (let i = 0; i < args.length; i += 2) {
  const match = args[i] === '--expect' && /^([1-9]\d*):([a-f0-9]{64})$/.exec(args[i + 1] ?? '');
  if (match) expected.push({ seq: Number(match[1]), entryHash: match[2] });
  else usable = false;
}

if (!url || !usable) {
  console.error('Usage: SPENDPROOF_DATABASE_URL=... [SPENDPROOF_AUDIT_SECRET=...] npm run audit:verify -- [--expect <seq>:<entryHash>]...');
  process.exitCode = 2;
} else {
  const db = new Database(url, 1);
  try {
    const report = verifyChain(await new PostgresAuditLog(db).all(), { secret, expected });
    console.log(JSON.stringify({ ...report, macChecked: secret !== undefined, receiptsChecked: expected.length }, null, 2));
    console.log(report.ok ? 'AUDIT_CHAIN_OK' : 'AUDIT_CHAIN_TAMPERED');
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    // Driver messages can contain connection details.
    console.error('AUDIT_CHAIN_UNREADABLE: could not read the audit log.');
    process.exitCode = 2;
  } finally { await db.close(); }
}
