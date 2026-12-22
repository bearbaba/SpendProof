import { randomUUID } from 'node:crypto';
import { mintOwnerApproval } from '../lib/owner-approval.ts';
import { cents } from '../lib/policy.ts';

// Mint a single-use, HMAC-signed owner approval for one proposed purchase.
// The secret stays in your shell environment; only the token is sent to the
// server (header x-spendproof-owner-approval). Never commit the secret.
//
// Usage:
//   SPENDPROOF_OWNER_APPROVAL_SECRET=... npm run approve:owner -- \
//     --amount 0.25 --payee api.weather.example.org [--owner owner-1] [--scope default-budget] [--minutes 10]

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const secret = process.env.SPENDPROOF_OWNER_APPROVAL_SECRET;
const amountCents = cents(Number(opt('amount', '')));
const payee = opt('payee', '');
const ownerId = opt('owner', 'owner-1');
const budgetScope = opt('scope', undefined);
const minutes = Number(opt('minutes', '10'));

if (!secret || secret.length < 32) {
  console.error('NOT_CONFIGURED: set SPENDPROOF_OWNER_APPROVAL_SECRET (32+ chars) in the environment. It is never printed.');
  process.exitCode = 2;
} else if (amountCents === null || !payee || !Number.isFinite(minutes) || minutes <= 0 || minutes > 60) {
  console.error('Usage: npm run approve:owner -- --amount 0.25 --payee api.example.org [--owner owner-1] [--scope default-budget] [--minutes 10]');
  process.exitCode = 2;
} else {
  const now = new Date();
  const token = mintOwnerApproval(secret, {
    ownerId, amountCents, currency: 'USD', payee: payee.toLowerCase(),
    nonce: randomUUID(), ...(budgetScope ? { budgetScope } : {}), issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + minutes * 60_000).toISOString(),
  });
  console.log(token);
  console.error(`Single-use approval for ${amountCents}c USD to ${payee}, expires in ${minutes} min. Send as header: x-spendproof-owner-approval`);
}
