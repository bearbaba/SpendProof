import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { checkEvidenceUrl, isPublicAddress, nextHop, verifyEvidenceUrl, type EvidenceOptions } from '../lib/evidence-url.ts';

const PUBLIC = '93.184.216.34';

/**
 * A local server stands in for the internet: names resolve to a public
 * address, which passes the real checks, and only then is dialled locally.
 */
async function withSite(handler: http.RequestListener, run: (options: EvidenceOptions, hits: string[], dialled: string[]) => Promise<void>) {
  const hits: string[] = [], dialled: string[] = [];
  const server = http.createServer((req, res) => { hits.push(`${req.headers.host}${req.url}`); handler(req, res); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await run({
      resolve: async () => [PUBLIC],
      dial: address => { dialled.push(address); return { address: '127.0.0.1', port }; },
    }, hits, dialled);
  } finally { server.closeAllConnections(); server.close(); }
}
const page = (res: http.ServerResponse, body = 'price: 0.25 USD') => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(body); };

test('private, loopback, link-local, metadata and special addresses are not public', () => {
  for (const a of [
    '127.0.0.1', '127.8.8.8', '0.0.0.0', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '169.254.170.2', '100.64.0.1', '100.100.100.200', '168.63.129.16',
    '192.0.0.192', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd00:ec2::254', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:8.8.8.8', '64:ff9b::7f00:1',
    '2002:7f00:1::', '2001:0:7f00:1::', '2001:db8::1', 'not-an-ip', '',
  ]) assert.equal(isPublicAddress(a), false, a);
  for (const a of ['8.8.8.8', PUBLIC, '172.15.0.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111']) {
    assert.equal(isPublicAddress(a), true, a);
  }
});

test('forbidden URLs never cause a lookup or a connection', async () => {
  let calls = 0;
  const options = { resolve: async () => { calls++; return [PUBLIC]; }, dial: () => { calls++; return { address: '127.0.0.1', port: 1 }; } };
  for (const url of [
    'file:///etc/passwd', 'ftp://example.org/x', 'gopher://example.org/', 'data:text/html,hi', 'javascript:alert(1)',
    'http://localhost/', 'http://localhost./', 'http://app.localhost/', 'http://metadata.google.internal/', 'http://db.local/',
    'http://intranet/', 'http://user:pass@example.org/', 'http://example.org:8080/', 'https://example.org:22/',
    'http://127.0.0.1/', 'http://127.1/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://0177.0.0.1/', 'http://0/',
    'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://[::ffff:169.254.169.254]/', 'http://[fd00:ec2::254]/',
    'http://10.0.0.1/', 'http://①②⑦.0.0.1/', 'not a url', '',
  ]) assert.equal((await verifyEvidenceUrl(url, options)).ok, false, url);
  assert.equal(calls, 0);
  assert.equal(checkEvidenceUrl('https://example.org/pricing').ok, true);
  assert.equal(checkEvidenceUrl('http://example.org/pricing').ok, true);
});

test('a public name with any private DNS answer is refused before connecting', async () => {
  await withSite((_q, res) => page(res), async (options, hits) => {
    for (const answers of [['127.0.0.1'], ['169.254.169.254'], [PUBLIC, '10.0.0.1'], ['fd00:ec2::254'], ['::ffff:127.0.0.1']]) {
      assert.deepEqual(await verifyEvidenceUrl('http://evil.example.org/', { ...options, resolve: async () => answers }),
        { ok: false, reasonCode: 'EVIDENCE_ADDRESS_FORBIDDEN' });
    }
    assert.equal(hits.length, 0);
  });
});

test('DNS rebinding: one lookup per hop, and the checked address is the one dialled', async () => {
  await withSite((_q, res) => page(res), async (options, hits, dialled) => {
    let lookups = 0;
    const result = await verifyEvidenceUrl('http://rebind.example.org/', {
      ...options, resolve: async () => [lookups++ === 0 ? PUBLIC : '127.0.0.1'],
    });
    assert.equal(result.ok, true);
    assert.equal(lookups, 1);
    assert.deepEqual(dialled, [PUBLIC]);
    assert.deepEqual(hits, ['rebind.example.org/']);
  });
});

test('the default resolver is guarded too: a real name for loopback is refused', async () => {
  const original = (await import('node:dns')).default.promises;
  const lookup = original.lookup;
  original.lookup = (async () => [{ address: '127.0.0.1', family: 4 }]) as unknown as typeof lookup;
  try {
    assert.deepEqual(await verifyEvidenceUrl('https://points-home.example.org/'), { ok: false, reasonCode: 'EVIDENCE_ADDRESS_FORBIDDEN' });
  } finally { original.lookup = lookup; }
});

test('a reachable page is recorded with its size and SHA-256', async () => {
  await withSite((_q, res) => page(res), async options => {
    const result = await verifyEvidenceUrl('http://shop.example.org/pricing?ref=secret', options);
    assert.ok(result.ok);
    assert.equal(result.sha256, createHash('sha256').update('price: 0.25 USD').digest('hex'));
    assert.deepEqual([result.status, result.bytes, result.contentType, result.redirects], [200, 15, 'text/html', 0]);
    assert.equal(result.finalUrl, 'http://shop.example.org/pricing');
  });
});

test('redirects into the internal network are refused and never requested', async () => {
  for (const [location, reasonCode] of [
    ['http://169.254.169.254/latest/meta-data/', 'EVIDENCE_ADDRESS_FORBIDDEN'],
    ['http://127.0.0.1/admin', 'EVIDENCE_ADDRESS_FORBIDDEN'],
    ['http://[::1]/', 'EVIDENCE_ADDRESS_FORBIDDEN'],
    ['//localhost/', 'EVIDENCE_URL_FORBIDDEN'],
    ['http://example.org:6379/', 'EVIDENCE_URL_FORBIDDEN'],
    ['file:///etc/passwd', 'EVIDENCE_URL_FORBIDDEN'],
    ['http://inside.example.org/', 'EVIDENCE_ADDRESS_FORBIDDEN'], // public name, private address
  ]) {
    await withSite((_q, res) => { res.writeHead(302, { Location: location }); res.end(); }, async (options, hits) => {
      const resolve = async (host: string) => [host === 'inside.example.org' ? '10.0.0.7' : PUBLIC];
      assert.deepEqual(await verifyEvidenceUrl('http://start.example.org/', { ...options, resolve }), { ok: false, reasonCode }, location);
      assert.deepEqual(hits, ['start.example.org/'], location);
    });
  }
});

test('public redirects are followed up to the limit; https never steps down to http', async () => {
  await withSite((req, res) => {
    const n = Number(req.url!.slice(1));
    if (n > 0) { res.writeHead(302, { Location: `/${n - 1}` }); res.end(); } else page(res);
  }, async options => {
    const three = await verifyEvidenceUrl('http://hop.example.org/3', options);
    assert.ok(three.ok);
    assert.equal(three.redirects, 3);
    assert.deepEqual(await verifyEvidenceUrl('http://hop.example.org/4', options), { ok: false, reasonCode: 'EVIDENCE_TOO_MANY_REDIRECTS' });
  });
  assert.throws(() => nextHop(new URL('https://a.example.org/'), 'http://a.example.org/'), /EVIDENCE_REDIRECT_INVALID/);
  assert.throws(() => nextHop(new URL('https://a.example.org/'), undefined), /EVIDENCE_REDIRECT_INVALID/);
  assert.equal(nextHop(new URL('https://a.example.org/x'), '/y').href, 'https://a.example.org/y');
});

test('size cap holds with and without Content-Length', async () => {
  let sent = 0;
  await withSite((req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    if (req.url === '/declared') { res.setHeader('Content-Length', 5_000_000); res.write('x'); return; }
    if (req.url === '/exact') { res.end('x'.repeat(1000)); return; }
    const pump = () => { while (!res.destroyed && sent < 50_000_000) { sent += 16_384; if (!res.write('x'.repeat(16_384))) { res.once('drain', pump); return; } } res.end(); };
    pump();
  }, async options => {
    const small = { ...options, maxBytes: 1000 };
    assert.deepEqual(await verifyEvidenceUrl('http://big.example.org/declared', small), { ok: false, reasonCode: 'EVIDENCE_TOO_LARGE' });
    assert.deepEqual(await verifyEvidenceUrl('http://big.example.org/chunked', small), { ok: false, reasonCode: 'EVIDENCE_TOO_LARGE' });
    assert.ok(sent < 50_000_000, 'download was cut off');
    assert.equal((await verifyEvidenceUrl('http://big.example.org/exact', small)).ok, true);
  });
});

test('one deadline covers slow DNS, slow headers and a dripping body', async () => {
  const timers: NodeJS.Timeout[] = [];
  await withSite((req, res) => {
    if (req.url === '/headers') return;
    res.setHeader('Content-Type', 'text/plain');
    timers.push(setInterval(() => res.write('.'), 20));
  }, async options => {
    const slow = { ...options, timeoutMs: 200 };
    const cases: [string, EvidenceOptions][] = [
      ['http://slow.example.org/headers', slow], ['http://slow.example.org/drip', slow],
      ['http://slow.example.org/dns', { ...slow, resolve: () => new Promise<string[]>(() => {}) }],
    ];
    for (const [url, opts] of cases) {
      const started = Date.now();
      assert.deepEqual(await verifyEvidenceUrl(url, opts), { ok: false, reasonCode: 'EVIDENCE_TIMEOUT' }, url);
      assert.ok(Date.now() - started < 2_000, url);
    }
  });
  timers.forEach(clearInterval);
});

test('errors, empty pages, binaries, cut-off bodies and DNS failures are not evidence', async () => {
  await withSite((req, res) => {
    if (req.url === '/404') { res.statusCode = 404; return page(res); }
    if (req.url === '/empty') return page(res, '');
    if (req.url === '/zip') { res.setHeader('Content-Type', 'application/zip'); res.end('PK'); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 100 });
    res.write('partial', () => res.destroy());
  }, async options => {
    for (const [path, reasonCode] of [['404', 'EVIDENCE_HTTP_STATUS'], ['empty', 'EVIDENCE_EMPTY'], ['zip', 'EVIDENCE_CONTENT_TYPE'], ['cut', 'EVIDENCE_NETWORK']]) {
      assert.deepEqual(await verifyEvidenceUrl(`http://bad.example.org/${path}`, options), { ok: false, reasonCode }, path);
    }
    const resolve = async () => { throw new Error('ENOTFOUND'); };
    assert.deepEqual(await verifyEvidenceUrl('http://gone.example.org/', { ...options, resolve }), { ok: false, reasonCode: 'EVIDENCE_DNS_FAILED' });
  });
});
