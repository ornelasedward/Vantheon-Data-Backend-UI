// Evals of the /api/symbols rate-limit key behind realistic proxies. Each case sends a request through
// Fastify (inject, so headers and request.ip are parsed as in production) to a route that returns the
// symbols policy's key, and records (expected, actual). Writes the table when EVALS_OUT is set:
//   EVALS_OUT=factory/jobs/007-error-handling-the-traderx/evals.md npx vitest run services/api/src/client-ip.eval.test.ts
import { writeFileSync } from 'node:fs';
import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { SYMBOLS_POLICY, symbolsRateLimit } from './rate-limit';

const rows: { name: string; expected: string; actual: string; pass: boolean }[] = [];

afterAll(() => {
  const out = process.env.EVALS_OUT;
  if (!out) return;
  const table = rows.map((r) => `| ${r.name} | \`${r.expected}\` | \`${r.actual}\` | ${r.pass ? 'pass' : 'FAIL'} |`).join('\n');
  writeFileSync(
    out,
    `# Evals: rate-limit key behind a proxy (clientIp)\n\n` +
      `Run: \`EVALS_OUT=${out} npx vitest run services/api/src/client-ip.eval.test.ts\`\n` +
      `Each request goes through Fastify inject with the given TCP peer and headers; the key is what ` +
      `the symbols limiter buckets by. ${rows.filter((r) => r.pass).length}/${rows.length} pass.\n\n` +
      `| Case | Expected key | Actual key | Pass |\n| --- | --- | --- | --- |\n${table}\n`,
  );
});

async function keyFor(trustProxy: boolean, remoteAddress: string, headers: Record<string, string>) {
  const keyGenerator = symbolsRateLimit(120, trustProxy).keyGenerator!;
  const app = Fastify();
  app.get('/key', async (request) => ({ key: await keyGenerator(request) }));
  const res = await app.inject({ url: '/key', remoteAddress, headers });
  await app.close();
  return res.json().key as string;
}

const cases: [name: string, trustProxy: boolean, peer: string, headers: Record<string, string>, ip: string][] = [
  ['cloudflared on loopback sets CF-Connecting-IP', true, '127.0.0.1', { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7' }, '203.0.113.7'],
  ['cloudflared, visitor spoofs X-Forwarded-For (CF wins)', true, '127.0.0.1', { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4, 203.0.113.7' }, '203.0.113.7'],
  ['cloudflared, IPv6 visitor', true, '::1', { 'cf-connecting-ip': '2001:db8::42' }, '2001:db8::42'],
  ['nginx in Docker (172.18.x) appends X-Forwarded-For', true, '172.18.0.3', { 'x-forwarded-for': '198.51.100.9' }, '198.51.100.9'],
  ['nginx, chained proxies: first X-Forwarded-For entry', true, '172.18.0.3', { 'x-forwarded-for': '198.51.100.9, 10.0.0.5' }, '198.51.100.9'],
  ['nginx, visitor-sent X-Forwarded-For is first (spoofable, documented)', true, '172.18.0.3', { 'x-forwarded-for': '6.6.6.6, 198.51.100.9' }, '6.6.6.6'],
  ['proxy on a 10.x private network', true, '10.1.2.3', { 'cf-connecting-ip': '192.0.2.10' }, '192.0.2.10'],
  ['IPv4-mapped loopback peer, mapped visitor', true, '::ffff:127.0.0.1', { 'cf-connecting-ip': '::ffff:192.0.2.11' }, '192.0.2.11'],
  ['direct public peer sends both headers: ignored', true, '198.51.100.20', { 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '2.2.2.2' }, '198.51.100.20'],
  ['direct public IPv4-mapped peer is normalised', true, '::ffff:198.51.100.21', {}, '198.51.100.21'],
  ['local proxy, no headers: the proxy itself', true, '127.0.0.1', {}, '127.0.0.1'],
  ['local proxy, empty headers fall through to the peer', true, '127.0.0.1', { 'cf-connecting-ip': '', 'x-forwarded-for': '' }, '127.0.0.1'],
  ['local proxy, garbage CF-Connecting-IP falls through to X-Forwarded-For', true, '127.0.0.1', { 'cf-connecting-ip': 'unknown', 'x-forwarded-for': '198.51.100.30' }, '198.51.100.30'],
  ['local proxy, garbage X-Forwarded-For entry is not a key', true, '127.0.0.1', { 'x-forwarded-for': '<script>, 198.51.100.31' }, '127.0.0.1'],
  ['TRUST_PROXY off behind cloudflared: one shared bucket', false, '127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' }, '127.0.0.1'],
  ['TRUST_PROXY off, direct visitor', false, '198.51.100.40', { 'x-forwarded-for': '1.2.3.4' }, '198.51.100.40'],
];

describe('symbols rate-limit key behind proxies', () => {
  for (const [name, trustProxy, peer, headers, ip] of cases) {
    it(name, async () => {
      const expected = `${SYMBOLS_POLICY}:${ip}`;
      const actual = await keyFor(trustProxy, peer, headers);
      const label = `${name} (TRUST_PROXY ${trustProxy ? 'on' : 'off'}, peer ${peer})`;
      rows.push({ name: label, expected, actual, pass: actual === expected });
      expect(actual, label).toBe(expected);
    });
  }
});
