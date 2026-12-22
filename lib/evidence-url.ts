import { createHash } from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, isIPv4, type LookupFunction } from 'node:net';

/**
 * Server-side fetch of the caller-supplied evidence URL, hardened against SSRF.
 *
 * - http/https on default ports only, no credentials in the URL.
 * - Every address the name resolves to must be public; then the connection is
 *   pinned to a checked address, so a second DNS answer cannot redirect it.
 * - Redirects are followed by hand and each hop is checked the same way.
 * - One deadline covers DNS, connect, redirects and body; the body is capped.
 *
 * Success means "this URL answered with this content at this time". It says
 * nothing about whether the content is true or who the merchant is.
 */

export type EvidenceFailure =
  | 'EVIDENCE_URL_INVALID' | 'EVIDENCE_URL_FORBIDDEN' | 'EVIDENCE_ADDRESS_FORBIDDEN' | 'EVIDENCE_DNS_FAILED'
  | 'EVIDENCE_TOO_MANY_REDIRECTS' | 'EVIDENCE_REDIRECT_INVALID' | 'EVIDENCE_HTTP_STATUS'
  | 'EVIDENCE_CONTENT_TYPE' | 'EVIDENCE_TOO_LARGE' | 'EVIDENCE_EMPTY' | 'EVIDENCE_TIMEOUT' | 'EVIDENCE_NETWORK';

export type EvidenceResult =
  | { ok: true; finalUrl: string; status: number; contentType: string; bytes: number; sha256: string; redirects: number; fetchedAt: string }
  | { ok: false; reasonCode: EvidenceFailure };

export type EvidenceOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Test seams. Production passes none of these; addresses are always checked first. */
  resolve?: (hostname: string) => Promise<string[]>;
  dial?: (address: string, port: number) => { address: string; port: number };
  ca?: string;
};

class EvidenceError extends Error {
  readonly reasonCode: EvidenceFailure;
  constructor(reasonCode: EvidenceFailure) { super(reasonCode); this.reasonCode = reasonCode; }
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including the 169.254.169.254 metadata service
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['168.63.129.16', 32], // Azure's in-VM platform endpoint, despite being a public address
] as const) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20], // Teredo etc., documentation, 6to4
] as const) blocked.addSubnet(net, prefix, 'ipv6');

// IPv6 is allow-listed: only global unicast. That leaves out loopback, unique
// local, link-local, multicast, IPv4-mapped and NAT64 without naming each.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !blocked.check(address, 'ipv4');
  if (isIP(address) !== 6 || address.includes('%')) return false;
  return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

const INTERNAL_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'test', 'invalid', 'onion', 'home.arpa'];

/** URL-level rules. The URL parser already normalizes forms like 0x7f.1 or 2130706433. */
export function checkEvidenceUrl(raw: string): { ok: true; url: URL } | { ok: false; reasonCode: EvidenceFailure } {
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reasonCode: 'EVIDENCE_URL_INVALID' }; }
  const forbidden = { ok: false, reasonCode: 'EVIDENCE_URL_FORBIDDEN' } as const;
  if (raw.length > 2000 || !['http:', 'https:'].includes(url.protocol)) return forbidden;
  if (url.username || url.password || url.port) return forbidden;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const literal = host.startsWith('[') ? host.slice(1, -1) : host;
  if (isIP(literal)) return isPublicAddress(literal) ? { ok: true, url } : { ok: false, reasonCode: 'EVIDENCE_ADDRESS_FORBIDDEN' };
  if (!host.includes('.') || INTERNAL_SUFFIXES.some(s => host === s || host.endsWith('.' + s))) return forbidden;
  return { ok: true, url };
}

/** Where a redirect leads, under the same rules, never stepping down from https to http. */
export function nextHop(from: URL, location: string | undefined): URL {
  let target: string;
  try { target = new URL(location ?? '', from).href; } catch { throw new EvidenceError('EVIDENCE_REDIRECT_INVALID'); }
  const checked = checkEvidenceUrl(target);
  if (!location || (checked.ok && from.protocol === 'https:' && checked.url.protocol !== 'https:')) {
    throw new EvidenceError('EVIDENCE_REDIRECT_INVALID');
  }
  if (!checked.ok) throw new EvidenceError(checked.reasonCode);
  return checked.url;
}

const systemResolve = async (hostname: string): Promise<string[]> =>
  (await dns.promises.lookup(hostname, { all: true, verbatim: true })).map(a => a.address);

async function publicAddress(url: URL, options: EvidenceOptions): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try { addresses = await (options.resolve ?? systemResolve)(host); }
    catch { throw new EvidenceError('EVIDENCE_DNS_FAILED'); }
  }
  if (addresses.length === 0) throw new EvidenceError('EVIDENCE_DNS_FAILED');
  // One private answer among public ones is a rebinding setup, not a fallback.
  if (!addresses.every(isPublicAddress)) throw new EvidenceError('EVIDENCE_ADDRESS_FORBIDDEN');
  return addresses.find(isIPv4) ?? addresses[0];
}

const TYPES = /^(?:text\/[\w.+-]+|application\/(?:[\w.-]+\+)?(?:json|xml)|application\/pdf|application\/xhtml\+xml)$/;

type Hop = { redirect: string | undefined } | { status: number; contentType: string; bytes: number; sha256: string };

function requestHop(url: URL, address: string, maxBytes: number, signal: AbortSignal, options: EvidenceOptions): Promise<Hop> {
  const defaultPort = url.protocol === 'https:' ? 443 : 80;
  const target = options.dial?.(address, defaultPort) ?? { address, port: defaultPort };
  const family = isIP(target.address);
  // Name and TLS identity stay the hostname; only the address is fixed.
  const lookup: LookupFunction = (_host, opts, callback) => {
    if (opts.all) callback(null, [{ address: target.address, family }]);
    else callback(null, target.address, family);
  };
  // An IP-literal host never reaches lookup, so dial the checked address directly.
  const hostname = isIP(url.hostname.replace(/^\[|\]$/g, '')) ? target.address : url.hostname;
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => {
      reject(error instanceof EvidenceError ? error : new EvidenceError('EVIDENCE_NETWORK'));
      request.destroy();
    };
    const request = (url.protocol === 'https:' ? https : http).request({
      method: 'GET', hostname, port: target.port, path: url.pathname + url.search,
      agent: false, lookup, signal, ca: options.ca, maxHeaderSize: 16_384,
      headers: { Host: url.host, 'User-Agent': 'SpendProof-Evidence/1.0', Accept: '*/*', 'Accept-Encoding': 'identity' },
    }, response => {
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        resolve({ redirect: response.headers.location });
        request.destroy();
        return;
      }
      if (status < 200 || status > 299) return fail(new EvidenceError('EVIDENCE_HTTP_STATUS'));
      const contentType = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!TYPES.test(contentType)) return fail(new EvidenceError('EVIDENCE_CONTENT_TYPE'));
      if (Number(response.headers['content-length'] ?? 0) > maxBytes) return fail(new EvidenceError('EVIDENCE_TOO_LARGE'));
      const hash = createHash('sha256');
      let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) return fail(new EvidenceError('EVIDENCE_TOO_LARGE'));
        hash.update(chunk);
      });
      response.on('error', fail);
      response.on('end', () => {
        if (!response.complete) return fail(new EvidenceError('EVIDENCE_NETWORK'));
        if (bytes === 0) return fail(new EvidenceError('EVIDENCE_EMPTY'));
        resolve({ status, contentType, bytes, sha256: hash.digest('hex') });
      });
    });
    request.on('error', fail);
    request.end();
  });
}

export async function verifyEvidenceUrl(raw: string, options: EvidenceOptions = {}): Promise<EvidenceResult> {
  const maxBytes = options.maxBytes ?? 1_048_576;
  const maxRedirects = options.maxRedirects ?? 3;
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  // Raced rather than only signalled, because a DNS lookup cannot be aborted.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new EvidenceError('EVIDENCE_TIMEOUT')); abort.abort(); }, options.timeoutMs ?? 5_000);
  });
  const work = async (): Promise<EvidenceResult> => {
    const first = checkEvidenceUrl(raw);
    if (!first.ok) return first;
    let url = first.url;
    for (let redirects = 0; ; redirects++) {
      const address = await publicAddress(url, options);
      abort.signal.throwIfAborted();
      const hop = await requestHop(url, address, maxBytes, abort.signal, options);
      if (!('redirect' in hop)) {
        return { ok: true, finalUrl: url.origin + url.pathname, redirects, fetchedAt: new Date().toISOString(), ...hop };
      }
      if (redirects >= maxRedirects) throw new EvidenceError('EVIDENCE_TOO_MANY_REDIRECTS');
      url = nextHop(url, hop.redirect);
    }
  };
  try {
    return await Promise.race([work(), deadline]);
  } catch (error) {
    return { ok: false, reasonCode: error instanceof EvidenceError ? error.reasonCode : 'EVIDENCE_NETWORK' };
  } finally { clearTimeout(timer); }
}
