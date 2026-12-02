import { describe, expect, it, vi } from 'vitest';
import { Range } from '@/lib/candles';
import { getSymbolView } from '@/lib/symbol-view';
import { MemoryCacheStore } from '../cache/store';
import { ApiError } from '../errors';
import { createAlpacaProvider } from '../providers/alpaca';
import { fakeAlpaca, json } from '../providers/__fixtures__/alpaca/fake';
import { createFixtureProvider, fixtureProvider, type MarketProvider } from '../providers/fixture';
import { createRouterProvider } from '../providers/router';
import { openDatabase } from '../db/client';
import { migrate } from '../db/migrate';
import { createDailyBarsService } from './daily-bars';
import { createSymbolsService, SNAPSHOT_GRACE, SNAPSHOT_TTL } from './symbols';

const SECOND = 1000;
const HOUR = 3_600_000;

// Counts provider calls per method; the inner provider answers.
function counting(inner: MarketProvider) {
  const calls = { snapshot: 0, bars: 0 };
  const provider: MarketProvider = {
    name: inner.name,
    getSnapshot: (symbol) => (calls.snapshot++, inner.getSnapshot(symbol)),
    getBars: (symbol, range) => (calls.bars++, inner.getBars(symbol, range)),
  };
  return { calls, provider };
}

// One clock for the store and the service.
function setup(provider: MarketProvider, iso: string) {
  const c = { t: Date.parse(iso) };
  const service = createSymbolsService(provider, new MemoryCacheStore(() => c.t), () => new Date(c.t));
  return { c, service };
}

// Alpaca on the recorded JSON, counting HTTP requests through onCall. A switch fails the snapshot endpoint.
function recordedAlpaca(clock: { t: number }, symbols?: string[]) {
  const fake = fakeAlpaca({ symbols });
  const paths: string[] = [];
  const state = { failSnapshots: false };
  const fetch = async (input: string | URL | Request, init?: RequestInit) =>
    state.failSnapshots && String(input).includes('/v2/stocks/snapshots') ? json({ message: 'unauthorized' }, 401) : fake.fetch(input, init);
  const provider = createRouterProvider(
    createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now: () => new Date(clock.t), onCall: (path) => paths.push(path) }),
  );
  return { provider, paths, state };
}

describe('symbols service: per-call cache', () => {
  it('a view refresh inside the bars TTL makes exactly one snapshot call and no bars calls', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-01T15:00:00Z'); // Tue 10:00 New York, open
    await service.getView('NVDA', '1M');
    expect(calls).toEqual({ snapshot: 1, bars: 2 }); // 1M + 1Y
    c.t += 6 * SECOND;
    await service.getView('NVDA', '1M');
    expect(calls).toEqual({ snapshot: 2, bars: 2 });
  });

  it('with Alpaca, the same refresh makes exactly 1 HTTP request: the snapshot', async () => {
    const clock = { t: Date.parse('2026-12-01T15:00:00Z') };
    const { provider, paths } = recordedAlpaca(clock);
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    await service.getView('NVDA', '1M');
    expect(paths).toEqual(expect.arrayContaining(['/v2/stocks/snapshots', '/v2/stocks/bars']));
    expect(paths).toHaveLength(3);
    clock.t += 6 * SECOND;
    await service.getView('NVDA', '1M');
    // Inside the snapshot's grace window the refresh runs in the background.
    await vi.waitFor(() => expect(paths.slice(3)).toEqual(['/v2/stocks/snapshots']));
  });

  it('reads the 1Y bars once for a 1Y view', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { service } = setup(provider, '2026-12-01T15:00:00Z');
    await service.getView('NVDA', '1Y');
    expect(calls).toEqual({ snapshot: 1, bars: 1 });
  });

  it('shares the 1Y bars between ranges and with getBars', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { service } = setup(provider, '2026-12-01T15:00:00Z');
    await service.getView('NVDA', '1M');
    await service.getView('NVDA', '1W');
    await service.getBars('NVDA', '1Y');
    expect(calls).toEqual({ snapshot: 1, bars: 3 }); // 1M, 1Y, 1W
  });

  it('refreshes 1D bars after 60 s and closed ranges after 4 h', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-01T15:00:00Z');
    await service.getView('NVDA', '1D');
    expect(calls.bars).toBe(2); // 1D + 1Y
    c.t += 60 * SECOND;
    await service.getView('NVDA', '1D');
    expect(calls.bars).toBe(3); // 1D only
    c.t += 4 * HOUR - 60 * SECOND - 1;
    await service.getBars('NVDA', '1Y');
    expect(calls.bars).toBe(3);
    c.t += 1;
    await service.getBars('NVDA', '1Y');
    expect(calls.bars).toBe(4);
  });

  it('refreshes 1W bars after 5 min while the market is open', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-01T15:00:00Z'); // Tue 10:00 New York, open
    await service.getBars('NVDA', '1W');
    c.t += 5 * 60 * SECOND - 1;
    await service.getBars('NVDA', '1W');
    expect(calls.bars).toBe(1);
    c.t += 1;
    await service.getBars('NVDA', '1W');
    expect(calls.bars).toBe(2);
  });

  it('holds 1W bars for 4 h while the market is closed', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-01T22:00:00Z'); // Tue 17:00 New York, closed
    await service.getBars('NVDA', '1W');
    c.t += 4 * HOUR - 1;
    await service.getBars('NVDA', '1W');
    expect(calls.bars).toBe(1);
    c.t += 1;
    await service.getBars('NVDA', '1W');
    expect(calls.bars).toBe(2);
  });

  it('expires closed-market 1W bars at the next open', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-02T13:00:00Z'); // Wed 08:00 New York, opens in 1.5 h
    await service.getBars('NVDA', '1W');
    c.t = Date.parse('2026-12-02T14:29:59Z');
    await service.getBars('NVDA', '1W');
    expect(calls.bars).toBe(1);
    c.t = Date.parse('2026-12-02T14:30:00Z');
    await service.getBars('NVDA', '1W');
    expect(calls.bars).toBe(2);
  });
});

describe('symbols service: market closed', () => {
  it('holds an equity snapshot from after the close until the next open', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-01T22:00:00Z'); // Tue 17:00 New York
    await service.getView('NVDA', '1M');
    expect(calls.snapshot).toBe(1);
    c.t += 16 * HOUR; // Wed 09:00 New York
    await service.getView('NVDA', '1M');
    expect(calls.snapshot).toBe(1);
    c.t = Date.parse('2026-12-02T14:30:01Z'); // Wed 09:30:01
    await service.getView('NVDA', '1M');
    expect(calls.snapshot).toBe(2);
  });

  it('holds a Friday-after-close snapshot until Monday 09:30 New York', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-04T21:30:00Z'); // Fri 16:30
    await service.getView('AAPL', '1M');
    c.t = Date.parse('2026-12-05T15:00:00Z'); // Sat
    await service.getView('AAPL', '1M');
    c.t = Date.parse('2026-12-07T14:29:59Z'); // Mon 09:29:59
    await service.getView('AAPL', '1M');
    expect(calls.snapshot).toBe(1);
    c.t = Date.parse('2026-12-07T14:30:00Z'); // Mon 09:30
    await service.getView('AAPL', '1M');
    expect(calls.snapshot).toBe(2);
  });

  it('keeps refreshing crypto every 5 s after hours', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-01T22:00:00Z');
    await service.getView('BTC', '1M');
    c.t += 4_999;
    await service.getView('BTC', '1M');
    expect(calls.snapshot).toBe(1);
    c.t += 1;
    await service.getView('BTC', '1M');
    expect(calls.snapshot).toBe(2);
  });

  it('stamps marketOpen: false and the last trade time on a held Alpaca snapshot', async () => {
    const clock = { t: Date.parse('2026-12-01T22:00:00Z') };
    const { provider, paths } = recordedAlpaca(clock);
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    await service.getView('NVDA', '1M');
    clock.t += 3 * HOUR;
    const view = await service.getView('NVDA', '1M');
    expect(view.quote).toMatchObject({ marketOpen: false, asOf: '2026-12-01T20:59:59.890Z' });
    expect(paths.filter((p) => p === '/v2/stocks/snapshots')).toHaveLength(1);
  });
});

describe('symbols service: failures', () => {
  it('serves the last-good snapshot as stale with no bars calls when Alpaca fails after the TTL', async () => {
    const clock = { t: Date.parse('2026-12-01T15:00:00Z') };
    const { provider, paths, state } = recordedAlpaca(clock);
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    expect((await service.getView('NVDA', '1M')).stale).toBe(false);
    clock.t += (SNAPSHOT_TTL + SNAPSHOT_GRACE + 1) * SECOND; // past the snapshot's grace window
    state.failSnapshots = true;
    const view = await service.getView('NVDA', '1M');
    expect(view.stale).toBe(true);
    expect(view.quote.price).toBe(156.75);
    expect(paths.slice(3)).toEqual(['/v2/stocks/snapshots']);
  });

  it('throws 502 ALPACA_UPSTREAM when the snapshot fails with no last-good', async () => {
    const clock = { t: Date.parse('2026-12-01T15:00:00Z') };
    const { provider, state } = recordedAlpaca(clock);
    state.failSnapshots = true;
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    const err = await service.getView('NVDA', '1M').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 502, code: 'ALPACA_UPSTREAM' });
  });

  it('a failed batch serves last-good per symbol', async () => {
    const clock = { t: Date.parse('2026-12-01T15:00:00Z') };
    const five = ['NVDA', 'AMD', 'AAPL', 'MSFT', 'TSLA'];
    const { provider, paths, state } = recordedAlpaca(clock, five);
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    await Promise.all(five.map((s) => service.getSnapshot(s)));
    clock.t += (SNAPSHOT_TTL + SNAPSHOT_GRACE + 1) * SECOND;
    state.failSnapshots = true;
    const reads = await Promise.all(five.map((s) => service.getSnapshot(s)));
    expect(reads.map((r) => [r.value.quote.symbol, r.stale])).toEqual(five.map((s) => [s, true]));
    expect(paths).toEqual(['/v2/stocks/snapshots', '/v2/stocks/snapshots']);
  });

  it('a missing symbol is null, the rest resolve: 404 for it alone', async () => {
    const clock = { t: Date.parse('2026-12-01T15:00:00Z') };
    const { provider, paths } = recordedAlpaca(clock);
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    const [nvda, zzzz, amd] = await Promise.all(['NVDA', 'ZZZZ', 'AMD'].map((s) => service.getSnapshot(s).catch((e) => e)));
    expect([nvda.value.quote.symbol, amd.value.quote.symbol]).toEqual(['NVDA', 'AMD']);
    expect(zzzz).toMatchObject({ status: 404, code: 'SYMBOL_NOT_FOUND' });
    expect(paths).toEqual(['/v2/stocks/snapshots']);
  });

  it('throws 404 SYMBOL_NOT_FOUND when a piece is missing', async () => {
    const clock = { t: Date.parse('2026-12-01T15:00:00Z') };
    const { provider } = recordedAlpaca(clock);
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    await expect(service.getView('ZZZZ', '1M')).rejects.toMatchObject({ status: 404, code: 'SYMBOL_NOT_FOUND' });
  });
});

describe('symbols service: view parity', () => {
  const now = new Date('2026-12-01T15:00:00Z');

  it.each(['AAPL', 'NVDA', 'TSLA', 'BTC', 'ETH'].flatMap((symbol) => Range.options.map((range) => [symbol, range] as const)))(
    '%s %s from the fixture provider equals lib getSymbolView',
    async (symbol, range) => {
      const service = createSymbolsService(createFixtureProvider(() => now), new MemoryCacheStore(() => now.getTime()), () => now);
      expect(await service.getView(symbol, range)).toEqual(getSymbolView(symbol, range, now));
    },
  );

  it('builds the Alpaca view with the recorded quote and stats', async () => {
    const clock = { t: Date.parse('2026-12-01T22:00:00Z') };
    const { provider } = recordedAlpaca(clock);
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    const view = await service.getView('NVDA', '1M');
    expect(view.quote).toEqual({
      symbol: 'NVDA',
      name: 'NVIDIA Corp.',
      assetClass: 'equity',
      price: 156.75,
      changePct24h: expect.closeTo(2.861, 3),
      asOf: '2026-12-01T20:59:59.890Z',
      source: 'alpaca-iex',
      delayed: false,
      marketOpen: false,
    });
    expect(view.stats).toEqual([
      { label: 'Day high', value: 159.975, unit: 'USD' },
      { label: 'Day low', value: 155.61, unit: 'USD' },
      { label: '24h volume', value: 4612926 },
      { label: '52w high', value: 159.975, unit: 'USD' },
      { label: '52w low', value: 141.2, unit: 'USD' },
    ]);
    expect(view.summary.text).toContain('NVIDIA Corp. is up 2.86% today at');
    expect(view.stale).toBe(false);
  });
});

describe('symbols service: live write-through', () => {
  it('getSnapshot is the cached snapshot read getView uses', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { service } = setup(provider, '2026-12-01T15:00:00Z');
    const { value, stale } = await service.getSnapshot('NVDA');
    await service.getView('NVDA', '1M');
    expect(calls.snapshot).toBe(1);
    expect([value.quote.symbol, stale]).toEqual(['NVDA', false]);
  });

  it('applyTrade updates the cached snapshot: price, change vs prevClose, asOf, day range and volume', async () => {
    const clock = { t: Date.parse('2026-12-01T15:00:00Z') };
    const { provider, paths } = recordedAlpaca(clock);
    const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), () => new Date(clock.t));
    const { value: before } = await service.getSnapshot('NVDA');
    const prevClose = 152.39;
    const after = await service.applyTrade('NVDA', { price: 190, size: 50, at: '2026-12-01T15:00:01.000Z' }, prevClose);
    expect(after?.quote).toMatchObject({ price: 190, asOf: '2026-12-01T15:00:01.000Z', marketOpen: true });
    expect(after?.quote.changePct24h).toBeCloseTo((190 / prevClose - 1) * 100, 10);
    expect([after?.dayHigh, after?.dayLow, after?.dayVolume]).toEqual([190, before.dayLow, before.dayVolume + 50]);
    // REST reads the written snapshot, with no new upstream call, and keeps it SNAPSHOT_TTL (5 s) from the trade.
    clock.t += 4 * SECOND;
    const view = await service.getView('NVDA', '1D');
    expect(view.quote.price).toBe(190);
    expect(paths.filter((p) => p === '/v2/stocks/snapshots')).toHaveLength(1);
  });

  it('applyTrade writes nothing when no snapshot is cached', async () => {
    const { service } = setup(fixtureProvider, '2026-12-01T15:00:00Z');
    expect(await service.applyTrade('NVDA', { price: 190, size: 1, at: '2026-12-01T15:00:01.000Z' }, 180)).toBeNull();
  });

  it('refreshSnapshot reads the provider and replaces the cached snapshot', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { service } = setup(provider, '2026-12-01T15:00:00Z');
    await service.getSnapshot('NVDA');
    await service.applyTrade('NVDA', { price: 1, size: 1, at: '2026-12-01T15:00:01.000Z' }, 2);
    const fresh = await service.refreshSnapshot('NVDA');
    expect(calls.snapshot).toBe(2);
    expect((await service.getSnapshot('NVDA')).value).toEqual(fresh);
    expect(fresh?.quote.price).toBe(182.4);
  });
});

// Snapshot calls wait on a gate while one is set, so a test can see whether a read waits on the provider.
function gated(inner: MarketProvider) {
  const calls = { snapshot: 0 };
  const state: { gate: Promise<void> | null; open: () => void } = { gate: null, open: () => {} };
  const close = () => (state.gate = new Promise<void>((r) => (state.open = r)));
  const provider: MarketProvider = {
    name: inner.name,
    getSnapshot: async (symbol) => {
      calls.snapshot++;
      if (state.gate) await state.gate;
      return inner.getSnapshot(symbol);
    },
    getBars: (symbol, range) => inner.getBars(symbol, range),
  };
  return { calls, provider, close, open: () => state.open() };
}

// True when the promise settles before the next macrotask.
async function settled(p: Promise<unknown>) {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((r) => setTimeout(r, 0));
  return done;
}

describe('symbols service: stale-while-revalidate', () => {
  it('a closed-market snapshot keeps its held-to-open TTL and has no grace: the first read after the open waits', async () => {
    const { calls, provider, close, open } = gated(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-05T15:00:00Z'); // Sat
    await service.getSnapshot('AAPL');
    c.t = Date.parse('2026-12-07T14:29:59Z'); // Mon 09:29:59 New York
    await service.getSnapshot('AAPL');
    expect(calls.snapshot).toBe(1);
    c.t = Date.parse('2026-12-07T14:30:00Z'); // Mon 09:30
    close();
    const read = service.getSnapshot('AAPL');
    expect(await settled(read)).toBe(false);
    expect(calls.snapshot).toBe(2);
    open();
    expect((await read).stale).toBe(false);
  });

  it('an open-market snapshot 10 s old is served at once and refreshed by exactly one provider call', async () => {
    const { calls, provider, close, open } = gated(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-01T15:00:00Z'); // Tue 10:00 New York, open
    const { value: before } = await service.getSnapshot('NVDA');
    c.t += 10 * SECOND;
    close();
    const read = service.getSnapshot('NVDA');
    expect(await settled(read)).toBe(true);
    expect(await read).toEqual({ value: before, stale: false });
    expect(calls.snapshot).toBe(2);
    await service.getSnapshot('NVDA');
    expect(calls.snapshot).toBe(2);
    open();
  });

  it('applyTrade on a snapshot inside grace writes through, and the next read is fresh with no provider call', async () => {
    const { calls, provider } = counting(fixtureProvider);
    const { c, service } = setup(provider, '2026-12-01T15:00:00Z');
    await service.getSnapshot('NVDA');
    c.t += (SNAPSHOT_TTL + 10) * SECOND;
    const after = await service.applyTrade('NVDA', { price: 190, size: 1, at: '2026-12-01T15:00:15.000Z' }, 180);
    expect(after).not.toBeNull();
    const { value } = await service.getSnapshot('NVDA');
    expect(value.quote.price).toBe(190);
    expect(calls.snapshot).toBe(1);
  });
});

// Alpaca with synthetic NVDA daily bars and stored history in a fresh :memory: db.
function storedHistory(iso: string) {
  const clock = { t: Date.parse(iso) };
  const now = () => new Date(clock.t);
  const fake = fakeAlpaca({ synthDaily: true });
  const provider = createRouterProvider(createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch: fake.fetch, now }));
  const db = openDatabase(':memory:');
  migrate(db);
  const service = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), now, createDailyBarsService(db, provider.dailyHistory!, now));
  const barsCalls = () => fake.requests.filter((r) => r.url.pathname === '/v2/stocks/bars').length;
  return { clock, db, service, barsCalls };
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

describe('symbols service: stored daily history', () => {
  it('ends the daily series with the snapshot daily bar during a session, and never stores it', async () => {
    const { db, service } = storedHistory('2026-12-01T15:00:00Z'); // Tue 10:00 New York
    const view = await service.getView('NVDA', '1M');
    expect(view.bars.at(-1)).toEqual({ t: Date.UTC(2026, 11, 1, 5), o: 157.14, h: 159.975, l: 155.61, c: 156.75, v: 4612926 });
    expect(day(view.bars.at(-2)!.t)).toBe('2026-11-30');
    expect((await service.getBars('NVDA', 'YTD')).at(-1)).toEqual(view.bars.at(-1));
    expect(db.prepare("SELECT COUNT(*) AS n FROM daily_bars WHERE date >= '2026-12-01'").get()).toEqual({ n: 0 });
  });

  it('YTD starts on the first trading day of the year, 3M within 92 days', async () => {
    const { service } = storedHistory('2026-12-01T15:00:00Z');
    const ytd = await service.getView('NVDA', 'YTD');
    expect(day(ytd.bars[0].t)).toBe('2026-01-02'); // Jan 1 is a holiday in the fake
    const threeMonths = await service.getBars('NVDA', '3M');
    expect(day(threeMonths[0].t)).toBe('2026-08-31'); // today − 92 days, a Monday
  });

  it('one year of history serves every daily range and the 52w stats with one bars call', async () => {
    const { service, barsCalls } = storedHistory('2026-12-01T15:00:00Z');
    await service.getView('NVDA', '1Y');
    for (const range of ['1M', '3M', 'YTD', '1Y'] as const) {
      await service.getView('NVDA', range);
      await service.getBars('NVDA', range);
    }
    expect(barsCalls()).toBe(1);
  });

  it('range tabs in any order make one history fill', async () => {
    for (const order of [['1M', '3M', 'YTD', '1Y'], ['YTD', '1M', '1Y', '3M']] as const) {
      const { service, barsCalls } = storedHistory('2026-12-01T15:00:00Z');
      const first: Record<string, string> = {};
      for (const range of order) first[range] = day((await service.getBars('NVDA', range))[0].t);
      expect(barsCalls()).toBe(1);
      expect(first).toEqual({ '1M': '2026-11-02', '3M': '2026-08-31', YTD: '2026-01-02', '1Y': '2025-12-01' });
    }
  });

  it('takes prevClose from the snapshot previous daily bar', async () => {
    const { service } = storedHistory('2026-12-01T15:00:00Z');
    expect((await service.getView('NVDA', '1D')).prevClose).toBe(152.39);
  });

  it('keeps crypto on the in-memory fixture path', async () => {
    const { db, service } = storedHistory('2026-12-01T15:00:00Z');
    expect((await service.getView('BTC', 'YTD')).quote.source).toBe('fixture');
    expect(await service.getBars('ETH', '3M')).toHaveLength(92);
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_bars').get()).toEqual({ n: 0 });
  });
});
