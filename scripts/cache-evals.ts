// Offline evals of the per-call cache in the symbols service: fixtures and recorded Alpaca JSON, no keys.
// Usage: npx tsx scripts/cache-evals.ts [out.md]  (default factory/jobs/004-cache-alpaca-per-upstream/evals.md)
import { isDeepStrictEqual } from 'node:util';
import { writeFileSync } from 'node:fs';
import { Range } from '@/lib/candles';
import { getSymbolView } from '@/lib/symbol-view';
import { MemoryCacheStore } from '@/services/api/src/cache/store';
import { ApiError } from '@/services/api/src/errors';
import { createAlpacaProvider } from '@/services/api/src/providers/alpaca';
import { fakeAlpaca, json } from '@/services/api/src/providers/__fixtures__/alpaca/fake';
import { createFixtureProvider, type MarketProvider } from '@/services/api/src/providers/fixture';
import { createRouterProvider } from '@/services/api/src/providers/router';
import { createSymbolsService } from '@/services/api/src/services/symbols';

const out = process.argv[2] ?? 'factory/jobs/004-cache-alpaca-per-upstream/evals.md';

// Router (crypto -> fixture, stocks -> Alpaca on recorded JSON) behind one clock, counting provider
// calls per method and Alpaca HTTP requests. A switch makes the snapshot endpoint answer 401.
function rig(iso: string) {
  const clock = { t: Date.parse(iso) };
  const now = () => new Date(clock.t);
  const fake = fakeAlpaca();
  const state = { failSnapshots: false };
  const calls = { snapshot: 0, bars: 0, http: 0 };
  const fetch = async (input: string | URL | Request, init?: RequestInit) =>
    state.failSnapshots && String(input).includes('/v2/stocks/snapshots') ? json({ message: 'unauthorized' }, 401) : fake.fetch(input, init);
  const router = createRouterProvider(
    createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now, onCall: () => calls.http++ }),
    createFixtureProvider(now),
  );
  const provider: MarketProvider = {
    name: router.name,
    getSnapshot: (symbol) => (calls.snapshot++, router.getSnapshot(symbol)),
    getBars: (symbol, range) => (calls.bars++, router.getBars(symbol, range)),
  };
  return { clock, state, calls, service: createSymbolsService(provider, new MemoryCacheStore(() => clock.t), now) };
}

type Step = {
  scenario: string;
  label: string;
  at: string;
  symbol: string;
  range: Range;
  failSnapshots?: boolean;
  expect: { snapshot: number; bars: number; http: number; result: string };
};

// Expected counts are per step (deltas). Bars: 1D 60 s, 1M/1Y 4 h, 1W 5 min open / 4 h closed (to the next open). Snapshot: 5 s open, until the next open closed.
const STEPS: Step[] = [
  { scenario: 'A', label: 'cold, market open (Tue 10:00 NY)', at: '2026-12-01T15:00:00Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 1, bars: 2, http: 3, result: 'fresh' } },
  { scenario: 'A', label: 'warm, +3 s (inside snapshot TTL)', at: '2026-12-01T15:00:03Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 0, bars: 0, http: 0, result: 'fresh' } },
  { scenario: 'A', label: 'price refresh, +6 s', at: '2026-12-01T15:00:06Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 1, bars: 0, http: 1, result: 'fresh' } },
  { scenario: 'A', label: 'switch to 1D, +7 s (2 bar pages)', at: '2026-12-01T15:00:07Z', symbol: 'NVDA', range: '1D', expect: { snapshot: 0, bars: 1, http: 2, result: 'fresh' } },
  { scenario: 'A', label: 'snapshot 401 after its TTL, bars cached', at: '2026-12-01T15:00:12Z', symbol: 'NVDA', range: '1M', failSnapshots: true, expect: { snapshot: 1, bars: 0, http: 1, result: 'stale' } },
  { scenario: 'A', label: 'after the close (Tue 17:00 NY), bars past 4 h', at: '2026-12-01T22:00:00Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 1, bars: 2, http: 3, result: 'fresh' } },
  { scenario: 'A', label: 'closed, +16 h (Wed 09:00 NY): snapshot held', at: '2026-12-02T14:00:00Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 0, bars: 2, http: 2, result: 'fresh' } },
  { scenario: 'A', label: 'open, Wed 09:30:01 NY', at: '2026-12-02T14:30:01Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 1, bars: 0, http: 1, result: 'fresh' } },
  { scenario: 'B', label: 'cold, Fri 16:30 NY', at: '2026-12-04T21:30:00Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 1, bars: 2, http: 3, result: 'fresh' } },
  { scenario: 'B', label: 'Sat 10:00 NY: snapshot held', at: '2026-12-05T15:00:00Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 0, bars: 2, http: 2, result: 'fresh' } },
  { scenario: 'B', label: 'Mon 09:29:59 NY: snapshot held', at: '2026-12-07T14:29:59Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 0, bars: 2, http: 2, result: 'fresh' } },
  { scenario: 'B', label: 'Mon 09:30 NY: snapshot refreshed', at: '2026-12-07T14:30:00Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 1, bars: 0, http: 1, result: 'fresh' } },
  { scenario: 'C', label: 'DST: cold, Fri 2026-03-06 16:30 EST', at: '2026-03-06T21:30:00Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 1, bars: 2, http: 3, result: 'fresh' } },
  { scenario: 'C', label: 'DST: Mon 09:29:59 EDT (13:29:59Z): held', at: '2026-03-09T13:29:59Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 0, bars: 2, http: 2, result: 'fresh' } },
  { scenario: 'C', label: 'DST: Mon 09:30 EDT (13:30Z): refreshed', at: '2026-03-09T13:30:00Z', symbol: 'NVDA', range: '1M', expect: { snapshot: 1, bars: 0, http: 1, result: 'fresh' } },
  { scenario: 'D', label: 'crypto BTC cold, after hours', at: '2026-12-01T22:00:00Z', symbol: 'BTC', range: '1M', expect: { snapshot: 1, bars: 2, http: 0, result: 'fresh' } },
  { scenario: 'D', label: 'crypto BTC +5 s: refreshed (no hold)', at: '2026-12-01T22:00:05Z', symbol: 'BTC', range: '1M', expect: { snapshot: 1, bars: 0, http: 0, result: 'fresh' } },
  { scenario: 'F', label: '1W cold, market open (Tue 10:00 NY)', at: '2026-12-01T15:00:00Z', symbol: 'NVDA', range: '1W', expect: { snapshot: 1, bars: 2, http: 3, result: 'fresh' } },
  { scenario: 'F', label: '1W +4:59 open: bars held', at: '2026-12-01T15:04:59Z', symbol: 'NVDA', range: '1W', expect: { snapshot: 1, bars: 0, http: 1, result: 'fresh' } },
  { scenario: 'F', label: '1W +5 min open: 1W bars refreshed', at: '2026-12-01T15:05:00Z', symbol: 'NVDA', range: '1W', expect: { snapshot: 0, bars: 1, http: 1, result: 'fresh' } },
  { scenario: 'G', label: '1W cold, closed (Tue 17:00 NY)', at: '2026-12-01T22:00:00Z', symbol: 'NVDA', range: '1W', expect: { snapshot: 1, bars: 2, http: 3, result: 'fresh' } },
  { scenario: 'G', label: '1W closed +3:59:59: bars held', at: '2026-12-02T01:59:59Z', symbol: 'NVDA', range: '1W', expect: { snapshot: 0, bars: 0, http: 0, result: 'fresh' } },
  { scenario: 'G', label: '1W closed +4 h: bars refreshed', at: '2026-12-02T02:00:00Z', symbol: 'NVDA', range: '1W', expect: { snapshot: 0, bars: 2, http: 2, result: 'fresh' } },
  { scenario: 'G', label: '1W Wed 08:00 NY, closed: bars past 4 h reloaded, 1W only until the open', at: '2026-12-02T13:00:00Z', symbol: 'NVDA', range: '1W', expect: { snapshot: 0, bars: 2, http: 2, result: 'fresh' } },
  { scenario: 'G', label: '1W Wed 09:30 NY: held 1W expires at the open', at: '2026-12-02T14:30:00Z', symbol: 'NVDA', range: '1W', expect: { snapshot: 1, bars: 1, http: 2, result: 'fresh' } },
  { scenario: 'E', label: 'snapshot 401 with no last-good', at: '2026-12-01T15:00:00Z', symbol: 'NVDA', range: '1M', failSnapshots: true, expect: { snapshot: 1, bars: 2, http: 3, result: '502 ALPACA_UPSTREAM' } },
];

// No top-level await: tsx runs this file as CommonJS.
async function main() {
  let passed = 0;
  let total = 0;

  const timeline: string[] = [];
  let scenario = '';
  let r = rig(STEPS[0].at);
  for (const [i, step] of STEPS.entries()) {
    if (step.scenario !== scenario) {
      scenario = step.scenario;
      r = rig(step.at);
    }
    r.clock.t = Date.parse(step.at);
    r.state.failSnapshots = step.failSnapshots ?? false;
    const before = { ...r.calls };
    let result: string;
    try {
      result = (await r.service.getView(step.symbol, step.range)).stale ? 'stale' : 'fresh';
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      result = `${err.status} ${err.code}`;
    }
    const got = { snapshot: r.calls.snapshot - before.snapshot, bars: r.calls.bars - before.bars, http: r.calls.http - before.http, result };
    const ok = isDeepStrictEqual(got, step.expect);
    total++;
    if (ok) passed++;
    const cell = (k: keyof Step['expect']) => (got[k] === step.expect[k] ? String(got[k]) : `${got[k]} (want ${step.expect[k]})`);
    timeline.push(
      `| ${i + 1} | ${step.scenario} | ${step.label} | ${step.at} | ${step.symbol} ${step.range} | ${cell('snapshot')} | ${cell('bars')} | ${cell('http')} | ${cell('result')} | ${ok ? 'pass' : 'FAIL'} |`,
    );
  }

  const parity: string[] = [];
  const now = new Date('2026-12-01T15:00:00Z');
  for (const symbol of ['AAPL', 'NVDA', 'TSLA', 'BTC', 'ETH']) {
    for (const range of Range.options) {
      const service = createSymbolsService(createFixtureProvider(() => now), new MemoryCacheStore(() => now.getTime()), () => now);
      const view = await service.getView(symbol, range);
      const ok = isDeepStrictEqual(view, getSymbolView(symbol, range, now));
      total++;
      if (ok) passed++;
      parity.push(`| ${symbol} ${range} | ${view.bars.length} | ${view.quote.price} | ${view.stats.map((s) => s.value).join(' / ')} | ${ok ? 'pass' : 'FAIL'} |`);
    }
  }

  // The Alpaca view built from cached pieces keeps the quote and stats of the recorded snapshot.
  const view = await rig('2026-12-01T22:00:00Z').service.getView('NVDA', '1M');
  const stats = view.stats.map((s) => s.value);
  const alpacaOk =
    view.quote.price === 156.75 &&
    view.quote.asOf === '2026-12-01T20:59:59.890Z' &&
    view.quote.marketOpen === false &&
    Math.abs(view.quote.changePct24h - 2.861) < 0.001 &&
    isDeepStrictEqual(stats, [159.975, 155.61, 4612926, 159.975, 141.2]);
  total++;
  if (alpacaOk) passed++;

  const md = `# Cache evals

Run ${new Date().toISOString()} with \`npx tsx scripts/cache-evals.ts\` (offline: \`lib/\` fixtures and the recorded
Alpaca JSON in \`services/api/src/providers/__fixtures__/alpaca/\`, no keys, no network).

**${passed}/${total} pass.**

## Call-count timeline

One symbols service per scenario, one clock for the cache and the service. Counts are for that step only:
provider \`getSnapshot\` calls, provider \`getBars\` calls, Alpaca HTTP requests (via \`onCall\`, pages and retries
included). TTLs: snapshot 5 s open (crypto always), held until the next 09:30 New York while an equity market is
closed; bars 1D 60 s, 1M/1Y 4 h, 1W 5 min while open and 4 h (never past the next open) while closed.

| # | Scn | Step | Clock (UTC) | View | Snapshot calls | Bars calls | HTTP | Result | |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
${timeline.join('\n')}

## Parity: service-built view (fixture provider) vs \`lib/symbol-view\` \`getSymbolView\`

At ${now.toISOString()}; deep equality of the whole view.

| View | Bars | Price | Stats (day high / day low / volume / 52w high / 52w low) | |
| --- | --- | --- | --- | --- |
${parity.join('\n')}

## Alpaca recorded view (NVDA 1M at 2026-12-01T22:00Z)

| Price | asOf | marketOpen | changePct24h | Stats | |
| --- | --- | --- | --- | --- | --- |
| ${view.quote.price} | ${view.quote.asOf} | ${view.quote.marketOpen} | ${view.quote.changePct24h.toFixed(3)} | ${stats.join(' / ')} | ${alpacaOk ? 'pass' : 'FAIL'} |
`;
  writeFileSync(out, md);
  console.log(`${passed}/${total} pass, wrote ${out}`);
  if (passed !== total) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
