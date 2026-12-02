// Evals of the API hardening limits: inbound rate limit, Alpaca budget, cache caps. Fake clock,
// fixture provider and recorded Alpaca JSON, no keys. Each case records (expected, actual) and asserts them.
// Writes the table when EVALS_OUT is set:
//   EVALS_OUT=factory/jobs/006-api-hardening-the-traderx/evals.md npx vitest run services/api/src/hardening.eval.test.ts
import { writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Range } from '@/lib/candles';
import { keys } from './cache/keys';
import { cached, MemoryCacheStore } from './cache/store';
import { fakeAlpaca, json } from './providers/__fixtures__/alpaca/fake';
import { ALPACA_REQUESTS_PER_MINUTE, createAlpacaProvider } from './providers/alpaca';
import { createRateBudget } from './providers/budget';
import { createRouterProvider } from './providers/router';
import { createSymbolsService, SNAPSHOT_GRACE, SNAPSHOT_TTL } from './services/symbols';
import { buildApp } from './server';

const config = {
  API_PORT: 0,
  CORS_ORIGIN: 'http://localhost:3000',
  DATABASE_PATH: ':memory:',
  RATE_LIMIT_SYMBOLS_PER_MINUTE: 120,
  TRUST_PROXY: 'off' as const,
  CACHE_MAX_ENTRIES: 2000,
  LAST_GOOD_MAX_ENTRIES: 2000,
  ALPACA_TRADING_URL: 'https://paper-api.alpaca.markets',
  ALPACA_STREAM_URL: 'wss://stream.data.alpaca.markets/v2/iex',
  ALPACA_STREAM_MAX_SYMBOLS: 30,
};

// Tue 2026-12-01 10:00 New York, market open (snapshot TTL 5 s).
const START = Date.parse('2026-12-01T15:00:00Z');

const rows: { name: string; expected: string; actual: string; pass: boolean }[] = [];
function record(name: string, expected: string, actual: string, pass: boolean) {
  rows.push({ name, expected, actual, pass });
  expect(pass, `${name}: expected ${expected}, got ${actual}`).toBe(true);
}

afterAll(() => {
  const out = process.env.EVALS_OUT;
  if (!out) return;
  const table = rows.map((r) => `| ${r.name} | ${r.expected} | ${r.actual} | ${r.pass ? 'pass' : 'FAIL'} |`).join('\n');
  writeFileSync(
    out,
    `# Evals: API hardening (symbols rate limit, Alpaca budget, capped caches)\n\n` +
      `Run: \`EVALS_OUT=${out} npx vitest run services/api/src/hardening.eval.test.ts\`\n` +
      `Fake clock from ${new Date(START).toISOString()} (market open), fixture provider (HTTP cases) and recorded Alpaca JSON ` +
      `re-keyed to any symbol (budget cases). ${rows.filter((r) => r.pass).length}/${rows.length} pass.\n\n` +
      `| Case | Expected | Actual | Pass |\n| --- | --- | --- | --- |\n${table}\n`,
  );
});

// Inbound: the plugin's store reads Date.now, so only Date is faked.
describe('inbound rate limit (fixture provider, 120/min per IP)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
  });
  afterEach(() => vi.useRealTimers());

  // n requests from each IP, spaced evenly over `spanMs`, round-robin across urls; returns statuses and Retry-After values.
  async function traffic(n: number, spanMs: number, urls: string[], ips = ['1.1.1.1']) {
    const app = await buildApp({ config });
    const statuses: number[] = [];
    const retryAfter: number[] = [];
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(START + Math.floor((i * spanMs) / n));
      for (const ip of ips) {
        const res = await app.inject({ url: urls[i % urls.length], remoteAddress: ip });
        statuses.push(res.statusCode);
        if (res.statusCode === 429) retryAfter.push(Number(res.headers['retry-after']));
      }
    }
    await app.close();
    return { ok: statuses.filter((s) => s === 200).length, limited: statuses.filter((s) => s === 429).length, retryAfter };
  }
  const summary = (r: { ok: number; limited: number }) => `${r.ok} × 200, ${r.limited} × 429`;

  it('one person switching chart ranges 4×/min', async () => {
    const r = await traffic(4, 60_000, Range.options.map((range) => `/api/symbols/NVDA/bars?range=${range}`));
    record('One person switches chart ranges 4×/min', '4 × 200, 0 × 429', summary(r), r.ok === 4 && r.limited === 0);
  });
  it('a page polling the view every 5 s for 1 min', async () => {
    const r = await traffic(12, 60_000, ['/api/symbols/NVDA']);
    record('Page polls the view every 5 s for 1 min (12 req)', '12 × 200, 0 × 429', summary(r), r.ok === 12 && r.limited === 0);
  });
  it('two tabs polling every 1 s (120/min, the boundary)', async () => {
    const r = await traffic(120, 60_000, ['/api/symbols/NVDA', '/api/symbols/NVDA/bars?range=1D']);
    record('Two tabs poll every 1 s (120/min, boundary)', '120 × 200, 0 × 429', summary(r), r.ok === 120 && r.limited === 0);
  });
  it('a scraper at 300/min', async () => {
    const r = await traffic(300, 60_000, ['/api/symbols/NVDA', '/api/symbols/TSLA', '/api/symbols/AAPL/bars']);
    const maxRetry = Math.max(...r.retryAfter);
    const minRetry = Math.min(...r.retryAfter);
    record(
      'Scraper at 300/min from one IP',
      '120 × 200, 180 × 429, Retry-After 1..60',
      `${summary(r)}, Retry-After ${minRetry}..${maxRetry}`,
      r.ok === 120 && r.limited === 180 && minRetry >= 1 && maxRetry <= 60,
    );
  });
  it('the scraper is let back in when its window ends', async () => {
    const app = await buildApp({ config });
    for (let i = 0; i < 121; i++) await app.inject({ url: '/api/symbols/NVDA', remoteAddress: '3.3.3.3' });
    const limited = (await app.inject({ url: '/api/symbols/NVDA', remoteAddress: '3.3.3.3' })).statusCode;
    vi.setSystemTime(START + 60_000);
    const after = (await app.inject({ url: '/api/symbols/NVDA', remoteAddress: '3.3.3.3' })).statusCode;
    await app.close();
    record('Over-limit IP after its 60 s window ends', '429 then 200', `${limited} then ${after}`, limited === 429 && after === 200);
  });
  it('two IPs at 100/min each', async () => {
    const r = await traffic(100, 60_000, ['/api/symbols/NVDA'], ['1.1.1.1', '2.2.2.2']);
    record('Two IPs at 100/min each', '200 × 200, 0 × 429', summary(r), r.ok === 200 && r.limited === 0);
  });
});

// Recorded Alpaca JSON for any symbol: asks the fake for NVDA and re-keys the answer.
function anySymbolAlpaca() {
  const fake = fakeAlpaca();
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const symbol = url.searchParams.get('symbols')!;
    url.searchParams.set('symbols', 'NVDA');
    const body = await (await fake.fetch(url, init)).json();
    const rekey = (m: Record<string, unknown> | null) => (m && 'NVDA' in m ? { [symbol]: m.NVDA } : m);
    return json('bars' in body ? { ...body, bars: rekey(body.bars) } : rekey(body));
  };
  return { fetch, requests: fake.requests };
}

function rig(perMinute = ALPACA_REQUESTS_PER_MINUTE) {
  const clock = { t: START };
  const now = () => new Date(clock.t);
  const alpaca = anySymbolAlpaca();
  const budget = createRateBudget({ perMinute, now: () => clock.t });
  const provider = createRouterProvider(createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch: alpaca.fetch, now, budget }));
  const store = new MemoryCacheStore(() => clock.t);
  return { clock, now, alpaca, budget, provider, store, service: createSymbolsService(provider, store, now) };
}

describe('Alpaca budget (200/min, recorded JSON)', () => {
  it('cold getView cost per range', async () => {
    const cost: Record<string, number> = {};
    for (const range of Range.options) {
      const { alpaca, service } = rig();
      await service.getView('NVDA', range);
      cost[range] = alpaca.requests.length;
    }
    const actual = Range.options.map((r) => `${r}=${cost[r]}`).join(', ');
    const pass = cost['1D'] >= 3 && cost['1D'] <= 4 && ['1W', '1M', '1Y'].every((r) => cost[r] >= 2 && cost[r] <= 3);
    record('Cold view Alpaca HTTP calls per range', '1D 3-4 (paging), others 2-3', actual, pass);
  });
  it('cold views across distinct symbols until the budget is hit', async () => {
    const { budget, service } = rig();
    let served = 0;
    let firstError = '';
    for (let i = 0; i < 100 && !firstError; i++) {
      try {
        await service.getView(`S${i}`, '1M');
        served++;
      } catch (err) {
        firstError = (err as { code?: string }).code ?? String(err);
      }
    }
    record(
      'Cold 1M views across distinct symbols in one minute',
      '66 served (3 calls each), then 502 ALPACA_UPSTREAM',
      `${served} served, budget used ${budget.used()}, then ${firstError}`,
      served === 66 && firstError === 'ALPACA_UPSTREAM',
    );
  });
  it('warm views inside the TTL cost no calls', async () => {
    const { clock, alpaca, service } = rig();
    await service.getView('NVDA', '1M');
    const before = alpaca.requests.length;
    for (let i = 0; i < 10; i++) {
      clock.t += 400;
      await service.getView('NVDA', '1M');
    }
    const extra = alpaca.requests.length - before;
    record('10 warm views inside the 5 s snapshot TTL', '0 extra calls', `${extra} extra calls`, extra === 0);
  });
  // Through the app a cold view costs 2 calls (snapshot + one year of daily bars kept in SQLite).
  it('budget refused for a warmed symbol serves the stale view', async () => {
    const { clock, provider, store, now } = rig(2);
    const app = await buildApp({ config, provider, store, now });
    const warm = await app.inject('/api/symbols/NVDA');
    clock.t += (SNAPSHOT_TTL + SNAPSHOT_GRACE) * 1000; // past the snapshot's grace window
    const res = await app.inject('/api/symbols/NVDA');
    await app.close();
    const actual = `${warm.statusCode} then ${res.statusCode} stale: ${res.json().stale}`;
    record('Budget used up, symbol warmed earlier', '200 then 200 stale: true', actual, res.statusCode === 200 && res.json().stale === true);
  });
  it('budget refused for a never-seen symbol is a 502', async () => {
    const { provider, store, now } = rig(2);
    const app = await buildApp({ config, provider, store, now });
    await app.inject('/api/symbols/NVDA');
    const res = await app.inject('/api/symbols/TSLA');
    await app.close();
    const actual = `${res.statusCode} ${res.json().code}`;
    record('Budget used up, symbol never seen', '502 ALPACA_UPSTREAM', actual, actual === '502 ALPACA_UPSTREAM');
  });
});

describe('cache caps (2,000 entries each)', () => {
  it('400 symbols × 5 keys fit; the 401st symbol evicts the least recently used entry', async () => {
    const store = new MemoryCacheStore(() => START);
    // Five keys per symbol (the snapshot and four bars ranges), so 400 symbols fill the 2,000 cap exactly.
    const ranges = ['1D', '1W', '1M', '1Y'] as const;
    const keysFor = (s: string) => [keys.snapshot(s), ...ranges.map((r) => keys.bars(s, r))];
    for (let i = 0; i < 400; i++) for (const k of keysFor(`S${i}`)) await store.set(k, i, 3600);
    let present = 0;
    for (let i = 0; i < 400; i++) for (const k of keysFor(`S${i}`)) if ((await store.get(k)) !== undefined) present++;
    // The reads above refreshed every key in order, so S0's snapshot is again the least recently used.
    await store.set(keys.snapshot('S400'), 400, 3600);
    const evicted = (await store.get(keys.snapshot('S0'))) === undefined;
    const kept = (await store.get(keys.bars('S0', '1D'))) !== undefined && (await store.get(keys.snapshot('S400'))) !== undefined;
    record(
      'Cache: 400 symbols × 5 keys, then one more key',
      '2000 present; LRU (S0 snapshot) evicted, rest kept',
      `${present} present; S0 snapshot ${evicted ? 'evicted' : 'kept'}, others ${kept ? 'kept' : 'lost'}`,
      present === 2000 && evicted && kept,
    );
  });
  it('last-good for a hot symbol survives 3,000 cold loads when read in between', async () => {
    const run = async (readBetween: boolean) => {
      let t = START;
      const store = new MemoryCacheStore(() => t);
      const hot = keys.snapshot('NVDA');
      await cached(store, hot, 60, async () => 'hot');
      for (let i = 0; i < 3000; i++) {
        await cached(store, keys.snapshot(`S${i}`), 60, async () => i);
        if (readBetween && i % 100 === 0) await cached(store, hot, 60, async () => 'hot');
      }
      t += 60_000;
      return cached(store, hot, 60, async () => {
        throw new Error('down');
      }).then(
        (r) => `stale: ${r.stale}`,
        () => 'rethrown',
      );
    };
    const [hot, cold] = [await run(true), await run(false)];
    record(
      'Last-good: hot key read every 100 of 3,000 cold loads, then upstream fails',
      'stale: true (control without reads: rethrown)',
      `${hot} (control: ${cold})`,
      hot === 'stale: true' && cold === 'rethrown',
    );
  });
});
