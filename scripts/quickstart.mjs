#!/usr/bin/env node
/**
 * One command that checks a fresh clone and says exactly what was and was not
 * verified. No credentials, wallet, payment or paid API call.
 *
 *   npm ci && npm run quickstart
 *
 * With TEST_DATABASE_URL set it also runs the two-instance Postgres tests.
 */
import { spawn } from 'node:child_process';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 6)) {
  console.error(`QUICKSTART_FAIL: Node.js 22.6 or newer is required (found ${process.version}).`);
  process.exit(1);
}
if (!process.env.npm_execpath) {
  console.error('QUICKSTART_FAIL: start it with "npm run quickstart".');
  process.exit(1);
}

const failed = [];
function step(script, proves) {
  const started = Date.now();
  return new Promise(resolve => {
    const child = spawn(process.execPath, [process.env.npm_execpath, 'run', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    child.on('close', code => {
      const count = /^# pass (\d+)$/m.exec(output)?.[1];
      console.log(`${code === 0 ? 'PASS' : 'FAIL'}  npm run ${script}  (${((Date.now() - started) / 1000).toFixed(1)}s${count ? `, ${count} tests passed` : ''}) - ${proves}`);
      if (code !== 0) { failed.push(script); console.log(output.split('\n').slice(-60).join('\n')); }
      resolve();
    });
  });
}

await Promise.all([
  step('test', 'policy, ledger, approval, SSRF guard and audit chain rules'),
  step('typecheck', 'types'),
  step('build', 'production build'),
]);
if (!failed.includes('build')) await step('smoke:production', 'the built server over real HTTP, including tampered decisions');

if (process.env.TEST_DATABASE_URL) {
  await step('test:postgres', 'the cap, nonces and audit log across two instances');
  if (!failed.includes('build')) await step('test:e2e', 'two real servers sharing one database');
} else {
  console.log('NOT RUN  test:postgres, test:e2e - the cross-instance cap was not checked here. Set TEST_DATABASE_URL to run them.');
}
console.log(failed.length ? `QUICKSTART_FAIL: ${failed.join(', ')}` : 'QUICKSTART_PASS: everything listed as PASS above was run on this machine.');
process.exitCode = failed.length ? 1 : 0;
