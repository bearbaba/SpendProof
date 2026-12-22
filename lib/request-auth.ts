import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Header-only credential handling.
 *
 * Credentials in URL query strings leak into logs, browser history, proxies
 * and referrers. SpendProof therefore accepts its access code ONLY via the
 * `x-spendproof-access` header (and owner approvals only via
 * `x-spendproof-owner-approval`), and rejects any request that puts a
 * credential-looking parameter in the query string — even a correct one —
 * so the bad habit fails loudly instead of silently working.
 */

const CREDENTIAL_PARAMS = new Set([
  'api_key', 'apikey', 'api-key', 'key', 'access', 'access_code', 'access-code',
  'token', 'auth', 'authorization', 'secret', 'password', 'code',
]);

export function credentialParamInQuery(url: string): string | null {
  try {
    const params = new URL(url).searchParams;
    for (const name of params.keys()) {
      if (CREDENTIAL_PARAMS.has(name.toLowerCase())) return name;
    }
    return null;
  } catch { return null; }
}

export function secretMatches(value: string, expected: string): boolean {
  const a = createHash('sha256').update(value).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
