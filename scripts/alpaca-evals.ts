// Live, read-only evals of the Alpaca provider. Needs the keys in .env.local.
// Usage: npx tsx scripts/alpaca-evals.ts [out.md]  (default factory/jobs/003-switch-the-symbol-chart/evals.md)
import { writeFileSync } from 'node:fs';
import type { Candle, Range } from '@/lib/candles';
import type { SymbolView } from '@/lib/symbol-view';
import { MemoryCacheStore } from '@/services/api/src/cache/store';
import { loadConfig } from '@/services/api/src/config';
import { ApiError } from '@/services/api/src/errors';
import { createAlpacaProvider } from '@/services/api/src/providers/alpaca';
import { createRouterProvider } from '@/services/api/src/providers/router';
import { createSymbolsService } from '@/services/api/src/services/symbols';

const out = process.argv[2] ?? 'factory/jobs/003-switch-the-symbol-chart/evals.md';
const { ALPACA_API_KEY_ID: keyId, ALPACA_API_SECRET_KEY: secretKey } = loadConfig();
if (!keyId || !secretKey) throw new Error('ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY must be set (.env.local)');

const provider = createRouterProvider(createAlpacaProvider({ keyId, secretKey }));
// Views are built by the symbols service from the cached pieces, as the API does.
const symbols = createSymbolsService(provider, new MemoryCacheStore());

// The service answers an unknown symbol with 404; the table shows it as null.
async function view(symbol: string, range: Range): Promise<SymbolView | null> {
  try {
    return await symbols.getView(symbol, range);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

type Case = { symbol: string; kind: 'view' | 'bars'; range: Range; expect?: 'null' | 'fixture' };
const CASES: Case[] = [
  { symbol: 'NVDA', kind: 'view', range: '1M' },
  { symbol: 'NVDA', kind: 'bars', range: '1D' },
  { symbol: 'NVDA', kind: 'bars', range: '1W' },
  { symbol: 'AAPL', kind: 'view', range: '1D' },
  { symbol: 'AAPL', kind: 'bars', range: '1Y' },
  { symbol: 'TSLA', kind: 'view', range: '1W' },
  { symbol: 'TSLA', kind: 'bars', range: '1D' },
  { symbol: 'TSLA', kind: 'bars', range: '1Y' },
  { symbol: 'MSFT', kind: 'view', range: '1Y' },
  { symbol: 'MSFT', kind: 'bars', range: '1W' },
  { symbol: 'SPY', kind: 'view', range: '1M' },
  { symbol: 'SPY', kind: 'bars', range: '1D' },
  { symbol: 'ZZZZ', kind: 'view', range: '1M', expect: 'null' },
  { symbol: 'BRK.B', kind: 'view', range: '1M' },
  { symbol: 'BTC', kind: 'view', range: '1M', expect: 'fixture' },
];

// The raw snapshot, read separately so the checks don't trust the provider's own mapping.
async function rawSnapshot(symbol: string) {
  const url = `https://data.alpaca.markets/v2/stocks/snapshots?symbols=${encodeURIComponent(symbol)}&feed=iex`;
  const res = await fetch(url, { headers: { 'APCA-API-KEY-ID': keyId!, 'APCA-API-SECRET-KEY': secretKey! } });
  if (!res.ok) throw new Error(`snapshot ${symbol}: HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, { latestTrade: { p: number }; dailyBar: { c: number }; prevDailyBar: { c: number } }>;
  return body[symbol];
}

const iso = (t: number) => new Date(t).toISOString().replace(':00.000Z', 'Z');
const pct = (a: number, b: number) => (a / b - 1) * 100;

// No top-level await: tsx runs this file as CommonJS.
async function main() {
  const rows: string[] = [];
  let passed = 0;
  for (const [i, c] of CASES.entries()) {
    const label = `${i + 1}. ${c.symbol} ${c.kind} ${c.range}`;
    const problems: string[] = [];
    const cells: string[] = [];
    try {
      const result = c.kind === 'view' ? await view(c.symbol, c.range) : await provider.getBars(c.symbol, c.range);
      if (c.expect === 'null') {
        if (result !== null) problems.push('expected null (404)');
        cells.push('-', '-', '-', '-', '-', '-', '-', `null (404)`);
      } else if (result === null) {
        problems.push('provider returned null');
        cells.push('-', '-', '-', '-', '-', '-', '-', '-');
      } else {
        const view = c.kind === 'view' ? (result as SymbolView) : null;
        const bars = view ? view.bars : (result as Candle[]);
        const ascending = bars.every((b, j) => j === 0 || b.t > bars[j - 1].t);
        if (!ascending) problems.push('bars not ascending');
        cells.push(String(bars.length), iso(bars[0].t), iso(bars.at(-1)!.t), ascending ? 'yes' : 'no');

        if (c.expect === 'fixture') {
          if (view?.quote.source !== 'fixture') problems.push(`source ${view?.quote.source}, expected fixture`);
          cells.push('-', '-', '-', `source ${view?.quote.source}`);
        } else {
          const snap = await rawSnapshot(c.symbol);
          const price = snap.latestTrade.p;
          const gap = pct(bars.at(-1)!.c, price);
          const limit = c.range === '1D' ? 0.5 : 2;
          if (Math.abs(gap) > limit) problems.push(`last close ${gap.toFixed(2)}% from price (limit ${limit}%)`);
          cells.push(`${gap.toFixed(3)}%`);

          if (view) {
            const recomputed = pct(snap.dailyBar.c, snap.prevDailyBar.c);
            const diff = view.quote.changePct24h - recomputed;
            if (Math.abs(diff) > 0.5) problems.push(`changePct24h ${diff.toFixed(2)} pp from dailyBar recompute`);
            const stat = (label: string) => view.stats.find((s) => s.label === label)!.value as number;
            const chain = [stat('52w low'), stat('Day low'), view.quote.price, stat('Day high'), stat('52w high')];
            const ordered = chain.every((v, j) => j === 0 || chain[j - 1] <= v);
            if (!ordered) problems.push('52w low ≤ day low ≤ price ≤ day high ≤ 52w high fails');
            cells.push(
              `${view.quote.changePct24h.toFixed(3)} vs ${recomputed.toFixed(3)}`,
              ordered ? 'yes' : `no (${chain.map((v) => v.toFixed(2)).join(' / ')})`,
              `${view.quote.source} · ${view.quote.asOf} · marketOpen ${view.quote.marketOpen}`,
            );
          } else {
            cells.push('-', '-', `price ${price}`);
          }
        }
      }
    } catch (err) {
      problems.push(`threw ${(err as Error).name}: ${(err as Error).message}`);
      cells.push('-', '-', '-', '-', '-', '-', '-', '-');
    }
    if (problems.length === 0) passed++;
    rows.push(`| ${label} | ${cells.join(' | ')} | ${problems.length ? `FAIL: ${problems.join('; ')}` : 'pass'} |`);
    console.log(label, problems.length ? problems.join('; ') : 'pass');
  }

  const md = `# Alpaca evals

Run ${new Date().toISOString()} with \`npx tsx scripts/alpaca-evals.ts\` (live, read-only, IEX feed).
Last close vs price: ≤0.5% for 1D, ≤2% otherwise. changePct24h (vs prevDailyBar.c, from latestTrade.p) vs
(dailyBar.c / prevDailyBar.c - 1): ≤0.5 pp. Order: 52w low ≤ day low ≤ price ≤ day high ≤ 52w high.

**${passed}/${CASES.length} pass.**

| Case | Bars | First t | Last t | Ascending | Last close vs price | changePct24h vs recompute | Range order | Quote | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
${rows.join('\n')}
`;
  writeFileSync(out, md);
  console.log(`${passed}/${CASES.length} pass, wrote ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
