// Live, read-only evals of chat symbol resolution against Alpaca's asset list. Needs the keys in .env.local.
// Usage: npx tsx scripts/universe-evals.ts [out.md]  (default factory/jobs/012-chat-understands-any-us/evals.md)
import { writeFileSync } from 'node:fs';
import { keys } from '@/services/api/src/cache/keys';
import { MemoryCacheStore } from '@/services/api/src/cache/store';
import { loadConfig } from '@/services/api/src/config';
import { createAlpacaAssetsProvider, createAlpacaProvider } from '@/services/api/src/providers/alpaca';
import type { Asset } from '@/services/api/src/providers/fixture';
import { createRouterProvider } from '@/services/api/src/providers/router';
import { createChatService } from '@/services/api/src/services/chat';
import { createSymbolsService } from '@/services/api/src/services/symbols';
import { createUniverseService, type Resolution } from '@/services/api/src/services/universe';

const out = process.argv[2] ?? 'factory/jobs/012-chat-understands-any-us/evals.md';
const config = loadConfig();
const { ALPACA_API_KEY_ID: keyId, ALPACA_API_SECRET_KEY: secretKey } = config;
if (!keyId || !secretKey) throw new Error('ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY must be set (.env.local)');

// Counts the asset list's bytes on the way through.
let bytes = 0;
const measuring: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  const body = await res.arrayBuffer();
  bytes += body.byteLength;
  return new Response(body, { status: res.status, headers: res.headers });
};

const assets = createAlpacaAssetsProvider({ keyId, secretKey, baseUrl: config.ALPACA_TRADING_URL, fetch: measuring });
const store = new MemoryCacheStore();
const universe = createUniverseService(assets, store, { warn: (obj, msg) => console.warn(msg, obj) });
const provider = createRouterProvider(createAlpacaProvider({ keyId, secretKey, nameOf: universe.nameOf }));
const chat = createChatService(createSymbolsService(provider, store), universe, { fixtureMode: false });

// Expected symbol, 'unknown:<token>', or null.
const CASES: [string, string | null][] = [
  ['AMD', 'AMD'],
  ['$PLTR', 'PLTR'],
  ['how is costco doing', 'COST'],
  ['what about apple', 'AAPL'],
  ['is it a good day', null],
  ['ZZZZ', 'unknown:ZZZZ'],
  ['what about microsoft', 'MSFT'],
  ['how is Palantir doing', 'PLTR'],
  ['$BRK.B', 'BRK.B'],
  ['tell me about walmart', 'WMT'],
  ['is ON up', 'ON'],
  ['how is the market today', null],
  ['should I buy now', null],
  ['what is going on', null],
  ['first day of trading', null],
  ['bitcoin', 'BTC'],
  ['F', 'F'],
  ['is it a good day', null],
];

const show = (r: Resolution) => (r === null ? null : r.kind === 'unknown' ? `unknown:${r.token}` : r.symbol);

// No top-level await: tsx runs this file as CommonJS.
async function main() {
  // One load, through the universe and its cache, as the API does at startup.
  const started = performance.now();
  await universe.warm();
  const loadMs = Math.round(performance.now() - started);
  const list = await store.get<Asset[]>(keys.assets('us_equity'));
  if (!list) throw new Error('asset list did not load (see the warning above)');
  console.log(`assets: ${list.length} rows, ${bytes} bytes, ${loadMs} ms`);

  const rows: string[] = [];
  let passed = 0;
  for (const [i, [message, expected]] of CASES.entries()) {
    const found = await universe.resolve(message);
    const actual = show(found);
    const ok = actual === expected;
    if (ok) passed++;
    const name = found?.kind === 'symbol' ? found.name : '-';
    rows.push(`| ${i + 1} | \`${message}\` | ${expected ?? 'null'} | ${actual ?? 'null'} | ${name} | ${ok ? 'pass' : 'FAIL'} |`);
    console.log(i + 1, message, expected, actual, ok ? 'pass' : 'FAIL');
  }

  const views: string[] = [];
  for (const message of ['how is AMD doing', 'how is costco doing', '$PLTR']) {
    const reply = await chat.reply(message);
    const q = reply.view?.quote;
    views.push(
      q
        ? `| \`${message}\` | ${q.symbol} | ${q.name} | ${q.price} | ${q.source} | ${q.asOf} | ${reply.text} |`
        : `| \`${message}\` | - | - | - | - | - | no card: ${reply.text} |`,
    );
  }

  const md = `# Universe evals

Run ${new Date().toISOString()} with \`npx tsx scripts/universe-evals.ts\` (live, read-only: Trading API
\`GET ${config.ALPACA_TRADING_URL}/v2/assets?status=active&asset_class=us_equity\`, market data on IEX).

## Asset list
- Rows kept (tradable, not OTC): **${list.length}**
- Body: **${(bytes / 1_000_000).toFixed(2)} MB** (${bytes} bytes)
- Load: **${loadMs} ms**

## Resolution: ${passed}/${CASES.length} match

| # | Message | Expected | Actual | Name | Result |
| --- | --- | --- | --- | --- | --- |
${rows.join('\n')}

## Chat views

| Message | Symbol | Name | Price | Source | asOf | Text |
| --- | --- | --- | --- | --- | --- | --- |
${views.join('\n')}
`;
  writeFileSync(out, md);
  console.log(`${passed}/${CASES.length} match, wrote ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
