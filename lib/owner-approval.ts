import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Server-verifiable owner approval.
 *
 * Before this module, "owner authorized" was a self-declared checkbox the
 * browser forwarded as a header; anyone could claim it. Now the protected
 * path requires an HMAC-signed approval token minted with a server secret
 * (SPENDPROOF_OWNER_APPROVAL_SECRET, >=32 chars) that only the owner holds.
 * The token binds amount, currency, payee, expiry and a single-use nonce.
 * Tampered, expired, mismatched or replayed approvals fail closed.
 *
 * Mint one locally with: npm run approve:owner -- --amount 0.25 --payee api.example.org
 * (scripts/sign-owner-approval.mjs reads the secret from the environment;
 * the secret itself is never sent to the server or printed.)
 */

export type OwnerApprovalPayload = {
  kind: 'SPENDPROOF_OWNER_APPROVAL_V1';
  ownerId: string;
  amountCents: number;
  currency: 'USD';
  payee: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
};

export type ApprovalExpectation = {
  amountCents: number;
  currency: 'USD';
  payee: string;
};

export type ApprovalVerdict =
  | { ok: true; payload: OwnerApprovalPayload }
  | { ok: false; reasonCode: 'APPROVAL_MISSING' | 'APPROVAL_MALFORMED' | 'APPROVAL_BAD_SIGNATURE' |
      'APPROVAL_EXPIRED' | 'APPROVAL_MISMATCH' | 'APPROVAL_REPLAYED' | 'APPROVAL_NOT_CONFIGURED' };

/** Single-use nonce registry. Same durability caveats as the ledger store. */
export interface NonceStore {
  has(nonce: string): boolean;
  add(nonce: string): void;
  readonly mode: string;
}

export class MemoryNonceStore implements NonceStore {
  readonly mode = 'memory-ephemeral';
  private seen = new Set<string>();
  has(nonce: string): boolean { return this.seen.has(nonce); }
  add(nonce: string): void { this.seen.add(nonce); }
}

function canonical(payload: OwnerApprovalPayload): string {
  return ['SPENDPROOF_OWNER_APPROVAL_V1', payload.ownerId, payload.amountCents,
    payload.currency, payload.payee, payload.nonce, payload.issuedAt, payload.expiresAt].join('|');
}

function sign(secret: string, payload: OwnerApprovalPayload): string {
  return createHmac('sha256', secret).update(canonical(payload)).digest('hex');
}

export function mintOwnerApproval(secret: string, payload: Omit<OwnerApprovalPayload, 'kind'>): string {
  if (secret.length < 32) throw new Error('Owner approval secret must contain at least 32 characters');
  const full: OwnerApprovalPayload = { kind: 'SPENDPROOF_OWNER_APPROVAL_V1', ...payload };
  const body = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  return `${body}.${sign(secret, full)}`;
}

const NONCE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

export function verifyOwnerApproval(
  secret: string | undefined,
  token: string | null | undefined,
  expected: ApprovalExpectation,
  nonces: NonceStore,
  now = new Date(),
): ApprovalVerdict {
  if (!secret || secret.length < 32) return { ok: false, reasonCode: 'APPROVAL_NOT_CONFIGURED' };
  if (!token) return { ok: false, reasonCode: 'APPROVAL_MISSING' };
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[a-f0-9]{64}$/.test(parts[1])) return { ok: false, reasonCode: 'APPROVAL_MALFORMED' };
  let payload: OwnerApprovalPayload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as OwnerApprovalPayload;
  } catch { return { ok: false, reasonCode: 'APPROVAL_MALFORMED' }; }
  if (!payload || payload.kind !== 'SPENDPROOF_OWNER_APPROVAL_V1' ||
      typeof payload.ownerId !== 'string' || !payload.ownerId ||
      !Number.isSafeInteger(payload.amountCents) || payload.amountCents <= 0 ||
      payload.currency !== 'USD' || typeof payload.payee !== 'string' || !payload.payee ||
      typeof payload.nonce !== 'string' || !NONCE_RE.test(payload.nonce) ||
      !Number.isFinite(Date.parse(payload.issuedAt)) || !Number.isFinite(Date.parse(payload.expiresAt))) {
    return { ok: false, reasonCode: 'APPROVAL_MALFORMED' };
  }
  const expectedSig = Buffer.from(sign(secret, payload), 'hex');
  const actualSig = Buffer.from(parts[1], 'hex');
  if (!timingSafeEqual(expectedSig, actualSig)) return { ok: false, reasonCode: 'APPROVAL_BAD_SIGNATURE' };
  if (Date.parse(payload.expiresAt) <= now.getTime()) return { ok: false, reasonCode: 'APPROVAL_EXPIRED' };
  if (payload.amountCents !== expected.amountCents || payload.currency !== expected.currency ||
      payload.payee.toLowerCase() !== expected.payee.toLowerCase()) {
    return { ok: false, reasonCode: 'APPROVAL_MISMATCH' };
  }
  if (nonces.has(payload.nonce)) return { ok: false, reasonCode: 'APPROVAL_REPLAYED' };
  nonces.add(payload.nonce);
  return { ok: true, payload };
}

/** Payee binding for a proposal: the endpoint host the owner approved paying. */
export function payeeOf(endpoint: string): string | null {
  try { return new URL(endpoint).hostname.toLowerCase(); } catch { return null; }
}
