// Evals of the /api/symbols rate-limit key behind realistic proxies. Each case sends a request through
// Fastify (inject, so headers and request.ip are parsed as in production) to a route that returns the
// symbols policy's key, and records (expected, actual). Writes the table when EVALS_OUT is set:
//   EVALS_OUT=factory/jobs/007-error-handling-the-traderx/evals.md npx vitest run services/api/src/client-ip.eval.test.ts
import { writeFileSync } from 'node:fs';
import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import type { Config } from './config';
import { SYMBOLS_POLICY, symbolsRateLimit } from './rate-limit';

type Mode = Config['TRUST_PROXY'];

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

async function keyFor(trustProxy: Mode, remoteAddress: string, headers: Record<string, string>) {
  const keyGenerator = symbolsRateLimit(120, trustProxy).keyGenerator!;
  const app = Fastify();
  app.get('/key', async (request) => ({ key: await keyGenerator(request) }));
  const res = await app.inject({ url: '/key', remoteAddress, headers });
  await app.close();
  return res.json().key as string;
}

const cases: [name: string, trustProxy: Mode, peer: string, headers: Record<string, string>, ip: string][] = [
  ['cloudflared on loopback sets CF-Connecting-IP', 'cloudflare', '127.0.0.1', { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7' }, '203.0.113.7'],
  ['cloudflared, visitor spoofs X-Forwarded-For and X-Real-IP (CF wins)', 'cloudflare', '127.0.0.1', { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '1.2.3.4' }, '203.0.113.7'],
  ['cloudflared, IPv6 visitor', 'cloudflare', '::1', { 'cf-connecting-ip': '2001:db8::42' }, '2001:db8::42'],
  ['cloudflare mode, no CF-Connecting-IP: spoofed XFF ignored, the socket', 'cloudflare', '127.0.0.1', { 'x-forwarded-for': '1.2.3.4' }, '127.0.0.1'],
  ['cloudflare mode, garbage CF-Connecting-IP: the socket', 'cloudflare', '127.0.0.1', { 'cf-connecting-ip': 'unknown' }, '127.0.0.1'],
  ['nginx in Docker (172.18.x) sets X-Real-IP', 'nginx', '172.18.0.3', { 'x-real-ip': '198.51.100.9', 'x-forwarded-for': '6.6.6.6, 198.51.100.9' }, '198.51.100.9'],
  ['nginx appends X-Forwarded-For only: the last entry', 'nginx', '172.18.0.3', { 'x-forwarded-for': '198.51.100.9' }, '198.51.100.9'],
  ['nginx, visitor-sent X-Forwarded-For first entry is ignored', 'nginx', '172.18.0.3', { 'x-forwarded-for': '6.6.6.6, 198.51.100.9' }, '198.51.100.9'],
  ['nginx, visitor spoofs CF-Connecting-IP: ignored', 'nginx', '172.18.0.3', { 'cf-connecting-ip': '6.6.6.6', 'x-real-ip': '198.51.100.9' }, '198.51.100.9'],
  ['nginx over NetBird (100.x peer), IPv6 visitor in X-Real-IP', 'nginx', '100.64.0.7', { 'x-real-ip': '2001:db8::7' }, '2001:db8::7'],
  ['nginx, garbage X-Real-IP falls through to the last XFF entry', 'nginx', '172.18.0.3', { 'x-real-ip': 'unknown', 'x-forwarded-for': '198.51.100.30' }, '198.51.100.30'],
  ['nginx, garbage last XFF entry: the socket, never an earlier entry', 'nginx', '172.18.0.3', { 'x-forwarded-for': '198.51.100.31, <script>' }, '172.18.0.3'],
  ['nginx, IPv4-mapped peer and mapped visitor', 'nginx', '::ffff:172.18.0.3', { 'x-real-ip': '::ffff:192.0.2.11' }, '192.0.2.11'],
  ['off behind cloudflared: one shared bucket', 'off', '127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' }, '127.0.0.1'],
  ['off, direct visitor sends every header: ignored', 'off', '198.51.100.40', { 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '1.1.1.1', 'x-forwarded-for': '1.2.3.4' }, '198.51.100.40'],
  ['off, direct IPv4-mapped peer is normalised', 'off', '::ffff:198.51.100.21', {}, '198.51.100.21'],
];

describe('symbols rate-limit key behind proxies', () => {
  for (const [name, trustProxy, peer, headers, ip] of cases) {
    it(name, async () => {
      const expected = `${SYMBOLS_POLICY}:${ip}`;
      const actual = await keyFor(trustProxy, peer, headers);
      const label = `${name} (TRUST_PROXY=${trustProxy}, peer ${peer})`;
      rows.push({ name: label, expected, actual, pass: actual === expected });
      expect(actual, label).toBe(expected);
    });
  }
});
