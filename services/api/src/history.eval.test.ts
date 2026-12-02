// Evals of stored daily history: closed bars in SQLite, gap fills, today's bar, 3M/YTD, prevClose.
// Fake clock, Alpaca on synthetic NVDA weekday bars (holidays 2026-01-01 and 2026-11-26), no keys.
// Each case records (expected, actual) and asserts them. Writes the table when EVALS_OUT is set:
//   EVALS_OUT=factory/jobs/009-historical-data-done-properly/evals.md npx vitest run services/api/src/history.eval.test.ts
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import type { Candle } from '@/lib/candles';
import { getSymbolView } from '@/lib/symbol-view';
import { MemoryCacheStore } from './cache/store';
import { openDatabase } from './db/client';
import { migrate } from './db/migrate';
import { fakeAlpaca, json } from './providers/__fixtures__/alpaca/fake';
import { createAlpacaProvider } from './providers/alpaca';
import { createRouterProvider } from './providers/router';
import { buildApp } from './server';
import { createDailyBarsService } from './services/daily-bars';

const config = {
  API_PORT: 0,
  CORS_ORIGIN: 'http://localhost:3000',
  DATABASE_PATH: ':memory:',
  RATE_LIMIT_SYMBOLS_PER_MINUTE: 120,
  TRUST_PROXY: 'off' as const,
  CACHE_MAX_ENTRIES: 2000,
  LAST_GOOD_MAX_ENTRIES: 2000,
};

// Tue 2026-12-01 10:00 New York, market open.
const START = '2026-12-01T15:00:00Z';

const rows: { name: string; expected: string; actual: string; pass: boolean }[] = [];
function record(name: string, expected: string, actual: string, pass: boolean) {
  rows.push({ name, expected, actual, pass });
  expect(pass, `${name}: expected ${expected}, got ${actual}`).toBe(true);
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  const out = process.env.EVALS_OUT;
  if (!out) return;
  const table = rows.map((r) => `| ${r.name} | ${r.expected} | ${r.actual} | ${r.pass ? 'pass' : 'FAIL'} |`).join('\n');
  writeFileSync(
    out,
    `# Evals: historical data (daily bars in SQLite, gap fills, 3M/YTD, prevClose)\n\n` +
      `Run: \`EVALS_OUT=${out} npx vitest run services/api/src/history.eval.test.ts\`\n` +
      `Fake clock (${START} unless a case says otherwise), Alpaca on synthetic NVDA weekday 1Day bars ` +
      `(holidays 2026-01-01 and 2026-11-26) and the recorded NVDA snapshot. ${rows.filter((r) => r.pass).length}/${rows.length} pass.\n\n` +
      `| Case | Expected | Actual | Pass |\n| --- | --- | --- | --- |\n${table}\n`,
  );
});

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

// An API start on synthetic Alpaca with its own cache and clock; counts bars requests (failed ones too).
async function start(iso: string, deps: { db?: DatabaseSync; databasePath?: string; failBars?: boolean } = {}) {
  const c = { t: Date.parse(iso) };
  const now = () => new Date(c.t);
  const fake = fakeAlpaca({ synthDaily: true });
  const bars: URL[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname !== '/v2/stocks/bars') return fake.fetch(input, init);
    bars.push(url);
    return deps.failBars ? json({ message: 'down' }, 500) : fake.fetch(input, init);
  };
  const provider = createRouterProvider(createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now }));
  const app = await buildApp({
    config: { ...config, ALPACA_TRADING_URL: 'https://paper-api.alpaca.markets', ALPACA_STREAM_URL: 'wss://stream.data.alpaca.markets/v2/iex', ALPACA_STREAM_MAX_SYMBOLS: 30, DATABASE_PATH: deps.databasePath ?? ':memory:' },
    provider,
    store: new MemoryCacheStore(() => c.t),
    now,
    db: deps.db,
  });
  return { app, c, bars, provider, now };
}

const count = (db: DatabaseSync, sql: string) => (db.prepare(sql).get() as { n: number }).n;

describe('stored daily history (synthetic Alpaca)', () => {
  it('1. a fresh API start serves the daily ranges from SQLite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-history-eval-'));
    tmpDirs.push(dir);
    const databasePath = join(dir, 'api.sqlite');
    const first = await start(START, { databasePath });
    const warm = (await first.app.inject('/api/symbols/NVDA?range=1Y')).json();
    await first.app.close();
    const second = await start(START, { databasePath });
    let same = true;
    for (const range of ['1M', '3M', 'YTD', '1Y']) {
      await second.app.inject(`/api/symbols/NVDA?range=${range}`);
      const bars = (await second.app.inject(`/api/symbols/NVDA/bars?range=${range}`)).json() as Candle[];
      if (range === '1Y') same = JSON.stringify(bars) === JSON.stringify(warm.bars);
    }
    await second.app.close();
    record(
      'Restart: 1M/3M/YTD/1Y views and /bars on a new process, same db file',
      '0 bars requests, 1Y bars equal the first start',
      `${second.bars.length} bars requests, 1Y ${same ? 'equal' : 'different'}`,
      second.bars.length === 0 && same,
    );
  });

  it('2. a gap fetches only the missing days', async () => {
    const db = openDatabase(':memory:');
    await (await start('2026-11-21T15:00:00Z', { db })).app.inject('/api/symbols/NVDA?range=1Y');
    const after = await start(START, { db });
    await after.app.inject('/api/symbols/NVDA?range=1Y');
    const asked = after.bars.map((u) => `${u.searchParams.get('start')}..${u.searchParams.get('end')}`).join(', ');
    const added = db.prepare("SELECT date FROM daily_bars WHERE date > '2026-11-20' ORDER BY date").all().map((r) => String(r.date).slice(5));
    await after.app.inject('/api/symbols/NVDA?range=1Y');
    record(
      'Span through Fri 11-20, clock Tue 12-01: gap fill, then a repeat',
      '1 request 2026-11-21..2026-11-30; adds 11-23,24,25,27,30; repeat 0',
      `${asked}; adds ${added.join(',')}; repeat ${after.bars.length - 1}`,
      asked === '2026-11-21..2026-11-30' && added.join(',') === '11-23,11-24,11-25,11-27,11-30' && after.bars.length === 1,
    );
  });

  it('3. a weekend-only gap and a known holiday make no re-probe', async () => {
    const db = openDatabase(':memory:');
    await (await start('2026-11-28T15:00:00Z', { db })).app.inject('/api/symbols/NVDA?range=1M'); // Sat: through Fri
    const monday = await start('2026-11-30T15:00:00Z', { db });
    await monday.app.inject('/api/symbols/NVDA?range=1M');

    const db2 = openDatabase(':memory:');
    await (await start('2026-11-26T15:00:00Z', { db: db2 })).app.inject('/api/symbols/NVDA?range=1M'); // Thu: through Wed
    const friday = await start('2026-11-27T15:00:00Z', { db: db2 });
    await friday.app.inject('/api/symbols/NVDA?range=1M');
    const first = friday.bars.length;
    await friday.app.inject('/api/symbols/NVDA?range=YTD');
    record(
      'Weekend gap (Mon 10:00) and Thanksgiving (Fri, span through Wed)',
      'weekend 0 requests; holiday 1 then 0',
      `weekend ${monday.bars.length}; holiday ${first} then ${friday.bars.length - first}`,
      monday.bars.length === 0 && first === 1 && friday.bars.length === 1,
    );
  });

  it("4. today's bar is shown but never stored", async () => {
    const db = openDatabase(':memory:');
    const { app } = await start(START, { db });
    const view = (await app.inject('/api/symbols/NVDA?range=1M')).json();
    const last = view.bars.at(-1) as Candle;
    const stored = count(db, "SELECT COUNT(*) AS n FROM daily_bars WHERE date >= '2026-12-01'");
    record(
      "Today's forming bar during the session",
      'last 1M bar = snapshot dailyBar (2026-12-01, c 156.75); 0 rows dated today',
      `last ${day(last.t)} c ${last.c}; ${stored} rows dated today`,
      day(last.t) === '2026-12-01' && last.c === 156.75 && stored === 0,
    );
  });

  it('5. YTD and 3M start where they should; fixture crypto answers both', async () => {
    const { app } = await start(START);
    const ytd = (await app.inject('/api/symbols/NVDA/bars?range=YTD')).json() as Candle[];
    const threeM = (await app.inject('/api/symbols/NVDA/bars?range=3M')).json() as Candle[];
    const btc = [(await app.inject('/api/symbols/BTC?range=YTD')).statusCode, (await app.inject('/api/symbols/BTC?range=3M')).statusCode];
    record(
      'YTD / 3M first bar, BTC (fixture) YTD and 3M',
      'YTD 2026-01-02, 3M ≥ 2026-08-31, BTC 200/200',
      `YTD ${day(ytd[0].t)}, 3M ${day(threeM[0].t)}, BTC ${btc.join('/')}`,
      day(ytd[0].t) === '2026-01-02' && day(threeM[0].t) >= '2026-08-31' && btc.join('/') === '200/200',
    );
  });

  it('6. prevClose', async () => {
    const { app } = await start(START);
    const nvda = (await app.inject('/api/symbols/NVDA?range=1D')).json();
    const at = new Date(START);
    const worst = Math.max(
      ...['AAPL', 'NVDA', 'TSLA', 'BTC', 'ETH'].map((s) => {
        const v = getSymbolView(s, '1D', at)!;
        return Math.abs((v.quote.price / v.prevClose! - 1) * 100 - v.quote.changePct24h);
      }),
    );
    record(
      'prevClose: Alpaca NVDA, and every fixture symbol',
      'NVDA 152.39 (prevDailyBar.c); fixtures price/prevClose−1 = 24h change (< 1e-9)',
      `NVDA ${nvda.prevClose}; worst fixture error ${worst.toExponential(1)}`,
      nvda.prevClose === 152.39 && worst < 1e-9,
    );
  });

  it('7. failures: stale from SQLite, 502 when empty, 404 writes nothing', async () => {
    const db = openDatabase(':memory:');
    await (await start('2026-11-21T15:00:00Z', { db })).app.inject('/api/symbols/NVDA?range=1M');
    const stale = await (await start(START, { db, failBars: true })).app.inject('/api/symbols/NVDA?range=1M');
    const empty = await (await start(START, { failBars: true })).app.inject('/api/symbols/NVDA?range=1M');
    const db2 = openDatabase(':memory:');
    const unknown = await (await start(START, { db: db2 })).app.inject('/api/symbols/ZZZZ?range=YTD');
    const written = count(db2, 'SELECT (SELECT COUNT(*) FROM daily_bars) + (SELECT COUNT(*) FROM daily_bar_spans) AS n');
    const actual = `${stale.statusCode} stale: ${stale.json().stale}; ${empty.statusCode} ${empty.json().code}; ${unknown.statusCode}, ${written} rows`;
    record(
      'Bars 500 during a gap / with an empty db / unknown symbol',
      '200 stale: true; 502 ALPACA_UPSTREAM; 404, 0 rows',
      actual,
      actual === '200 stale: true; 502 ALPACA_UPSTREAM; 404, 0 rows',
    );
  });

  it('8. single-flight per symbol', async () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const { provider, now, bars } = await start(START, { db });
    const service = createDailyBarsService(db, provider.dailyHistory!, now);
    await Promise.all(Array.from({ length: 10 }, () => service.getClosed('NVDA', '2025-11-30')));
    record('10 concurrent getClosed on an empty db', '1 bars request', `${bars.length} bars request(s)`, bars.length === 1);
  });

  it('first and last NVDA bar per daily range', async () => {
    const { app } = await start(START);
    const expected: Record<string, string> = {
      '1M': '2026-11-02..2026-12-01',
      '3M': '2026-08-31..2026-12-01',
      YTD: '2026-01-02..2026-12-01',
      '1Y': '2025-12-01..2026-12-01',
    };
    for (const [range, want] of Object.entries(expected)) {
      const bars = (await app.inject(`/api/symbols/NVDA/bars?range=${range}`)).json() as Candle[];
      const got = `${day(bars[0].t)}..${day(bars.at(-1)!.t)}`;
      record(`NVDA ${range} first..last bar (today from the snapshot)`, want, got, got === want);
    }
  });
});
