// Loaded into each server under test with NODE_OPTIONS=--require. It replaces
// the outside world only: the SERV upstream, DNS for one evidence host, and
// the route to that host's (public) address. Application code is untouched.
const dns = require('node:dns');
const net = require('node:net');

const HOST = 'evidence.example.org';
const ADDRESS = '93.184.216.34';
const lookup = dns.promises.lookup;
dns.promises.lookup = async (host, options) => {
  if (host === HOST) return [{ address: ADDRESS, family: 4 }];
  if (host === 'internal.example.org') return [{ address: '169.254.169.254', family: 4 }];
  return lookup(host, options);
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options && options.host === HOST) {
    options.lookup(HOST, { all: false }, (_error, address) => {
      if (address !== ADDRESS) throw new Error('evidence connection was not pinned to the checked address');
    });
    options.host = '127.0.0.1';
    options.port = Number(process.env.E2E_EVIDENCE_PORT);
  }
  return connect.apply(this, args);
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith('https://inference-api.openserv.ai/')) return realFetch(input, init);
  await new Promise(r => setTimeout(r, 300)); // keep requests overlapping
  if (process.env.E2E_SERV_FAILS) return new Response('down', { status: 500 });
  return Response.json({ model: 'mock', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
    summary: 'Mock review for the two-instance test.', risk: 'medium', concerns: [], evidenceGaps: [], recommendation: 'REVIEW',
  }) } }] });
};
