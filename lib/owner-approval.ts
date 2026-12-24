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
  /** Budget scope the owner charges this purchase to. Absent = default scope. */
  budgetScope?: string;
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
  delete(nonce: string): boolean;
  readonly mode: string;
}

export class MemoryNonceStore implements NonceStore {
  readonly mode = 'memory-ephemeral';
  private seen = new Set<string>();
  has(nonce: string): boolean { return this.seen.has(nonce); }
  add(nonce: string): void { this.seen.add(nonce); }
  delete(nonce: string): boolean { return this.seen.delete(nonce); }
}

function canonical(payload: OwnerApprovalPayload): string {
  return ['SPENDPROOF_OWNER_APPROVAL_V1', payload.ownerId, payload.amountCents,
    payload.currency, payload.payee, payload.nonce, payload.issuedAt, payload.expiresAt,
    ...(payload.budgetScope === undefined ? [] : [payload.budgetScope])].join('|');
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

const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const NONCE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

/**
 * Everything except single use: signature, expiry, amount and payee. A caller
 * using this must still consume the nonce atomically before acting on it.
 */
export function checkOwnerApproval(
  secret: string | undefined,
  token: string | null | undefined,
  expected: ApprovalExpectation,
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
      (payload.budgetScope !== undefined && (typeof payload.budgetScope !== 'string' || !SCOPE_RE.test(payload.budgetScope))) ||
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
  return { ok: true, payload };
}

export function verifyOwnerApproval(
  secret: string | undefined,
  token: string | null | undefined,
  expected: ApprovalExpectation,
  nonces: NonceStore,
  now = new Date(),
): ApprovalVerdict {
  const verdict = checkOwnerApproval(secret, token, expected, now);
  if (!verdict.ok) return verdict;
  if (nonces.has(verdict.payload.nonce)) return { ok: false, reasonCode: 'APPROVAL_REPLAYED' };
  nonces.add(verdict.payload.nonce);
  return verdict;
}

/** Atomic "first caller wins" nonce use; false means already used. */
export interface NonceConsumer {
  readonly mode: string;
  consume(nonce: string, expiresAt: string, holder?: string): Promise<boolean>;
  /**
   * Give back a nonce whose request ended without a review. Only the holder
   * that consumed it can, so a late call cannot undo someone else's use.
   */
  restore(nonce: string, holder: string): Promise<boolean>;
}

export function asNonceConsumer(store: NonceStore): NonceConsumer {
  const holders = new Map<string, string>();
  return {
    mode: store.mode,
    consume: async (nonce, _expiresAt, holder = '') => {
      if (store.has(nonce)) return false;
      store.add(nonce);
      holders.set(nonce, holder);
      return true;
    },
    restore: async (nonce, holder) => {
      if (holders.get(nonce) !== holder) return false;
      holders.delete(nonce);
      return store.delete(nonce);
    },
  };
}

export type BudgetClaims = { ownerId?: string | null; budgetScope?: string; budgetWindow?: string };
export type BudgetBucket = { ownerId: string; scope: string; windowKey: string };

/**
 * Which budget a purchase is charged to. Only the signed approval and the
 * server decide that: a caller who could name its own owner, scope or window
 * would get a fresh, empty budget for every new name. Caller-sent values are
 * accepted only when they agree; otherwise null (refuse).
 */
export function resolveBudgetBucket(
  approval: OwnerApprovalPayload, serverWindowKey: string, claims: BudgetClaims,
): BudgetBucket | null {
  const bucket = { ownerId: approval.ownerId, scope: approval.budgetScope ?? 'default-budget', windowKey: serverWindowKey };
  if (claims.ownerId != null && claims.ownerId !== bucket.ownerId) return null;
  if (claims.budgetScope !== undefined && claims.budgetScope !== bucket.scope) return null;
  if (claims.budgetWindow !== undefined && claims.budgetWindow !== bucket.windowKey) return null;
  return bucket;
}

/** Payee binding for a proposal: the endpoint host the owner approved paying. */
export function payeeOf(endpoint: string): string | null {
  try { return new URL(endpoint).hostname.toLowerCase(); } catch { return null; }
}
