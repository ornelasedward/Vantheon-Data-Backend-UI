// Data efficiency audit: Alpaca calls, latency and payload size per user action (docs/DATA-AUDIT.md).
// Start an API alone on a fresh database, with its log in a file, then run this against it:
//   API_PORT=4100 CORS_ORIGIN=http://localhost:3100 DATABASE_PATH=/tmp/audit.db npx tsx services/api/src/server.ts > /tmp/audit-api.log 2>&1 &
//   node scripts/data-audit.mjs http://localhost:4100 /tmp/audit-api.log
// Run during market hours for the open-market numbers; a fresh database makes the "cold" rows cold.
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const BASE = process.argv[2] ?? 'http://localhost:4100';
const LOG = process.argv[3];
if (!LOG) {
  console.error('usage: node scripts/data-audit.mjs <api base url> <api log file>');
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function upstream() {
  return readFileSync(LOG, 'utf8')
    .split('\n')
    .filter((l) => l.includes('"upstream call"'))
    .map((l) => JSON.parse(l).path);
}

async function get(path, init) {
  const t = performance.now();
  const res = await fetch(BASE + path, init);
  const body = Buffer.from(await res.arrayBuffer());
  return { path, status: res.status, ms: Math.round(performance.now() - t), bytes: body.length, gz: gzipSync(body).length };
}

async function scenario(name, fn) {
  const before = upstream().length;
  const t = performance.now();
  const results = await fn();
  const wall = Math.round(performance.now() - t);
  await sleep(300);
  const calls = upstream().slice(before);
  const byPath = {};
  for (const p of calls) byPath[p] = (byPath[p] ?? 0) + 1;
  const rs = [].concat(results);
  console.log(
    `${name.padEnd(46)} upstream=${String(calls.length).padStart(2)} ${JSON.stringify(byPath)}  wall=${wall}ms  ` +
      rs.map((r) => `[${r.status} ${r.ms}ms ${(r.bytes / 1024).toFixed(1)}KB gz ${(r.gz / 1024).toFixed(1)}KB]`).slice(0, 3).join(' ') +
      (rs.length > 3 ? ` …x${rs.length}` : ''),
  );
}

const chat = (message) =>
  get('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) });

for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(BASE + '/health')).ok) break;
  } catch {}
  await sleep(500);
}
await sleep(4000); // let the asset-list warm-up finish

console.log('--- symbol view');
await scenario('NVDA 1D view, cold (new DB)', () => get('/api/symbols/NVDA?range=1D'));
await scenario('NVDA 1D view, warm (<5 s)', () => get('/api/symbols/NVDA?range=1D'));
await scenario('NVDA 1M view, warm', () => get('/api/symbols/NVDA?range=1M'));
await scenario('NVDA 1Y view, warm', () => get('/api/symbols/NVDA?range=1Y'));
await scenario('NVDA 1W view (first 1W)', () => get('/api/symbols/NVDA?range=1W'));
await sleep(5500);
await scenario('NVDA 1D view after snapshot TTL (5 s)', () => get('/api/symbols/NVDA?range=1D'));

console.log('--- open a symbol screen (view 1D + watchlist, as the page does)');
await scenario('AMD screen, cold', () => Promise.all([get('/api/symbols/AMD?range=1D'), get('/api/watchlists/default')]));
await scenario('AMD screen again, warm', () => Promise.all([get('/api/symbols/AMD?range=1D'), get('/api/watchlists/default')]));
await sleep(5500);
await scenario('watchlist after snapshot TTL', () => get('/api/watchlists/default'));

console.log('--- range tabs on a card (bars endpoint)');
for (const r of ['1D', '1W', '1M', '3M', 'YTD', '1Y']) await scenario(`AAPL bars ${r}`, () => get(`/api/symbols/AAPL/bars?range=${r}`));

console.log('--- chat');
await scenario('chat "how is costco doing?" (cold symbol)', () => chat('how is costco doing?'));
await scenario('chat "$COST" again (warm)', () => chat('$COST'));

console.log('--- concurrency');
await scenario('20 concurrent cold MSFT 1D views', () => Promise.all(Array.from({ length: 20 }, () => get('/api/symbols/MSFT?range=1D'))));
await scenario('5 different cold symbols, 1D view each', () =>
  Promise.all(['META', 'GOOGL', 'NFLX', 'INTC', 'ORCL'].map((s) => get(`/api/symbols/${s}?range=1D`))));
