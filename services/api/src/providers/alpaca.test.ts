import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError } from '../errors';
import { cached, MemoryCacheStore } from '../cache/store';
import { keys } from '../cache/keys';
import { createAlpacaAssetsProvider, createAlpacaProvider } from './alpaca';
import { BudgetExceededError, createRateBudget } from './budget';
import bars1Day from './__fixtures__/alpaca/bars-1day.json';
import { fakeAlpaca, json } from './__fixtures__/alpaca/fake';

// Tuesday 2026-12-01 22:00 UTC = 17:00 New York, after the close.
const NOW = new Date('2026-12-01T22:00:00Z');

const provider = (fetch: typeof globalThis.fetch) =>
  createAlpacaProvider({ keyId: 'key-id', secretKey: 'secret', fetch, now: () => NOW });

afterEach(() => {
  vi.useRealTimers();
});

describe('alpaca provider: mapping', () => {
  it('maps the snapshot to a Quote', async () => {
    const snap = await provider(fakeAlpaca().fetch).getSnapshot('NVDA');
    expect(snap?.quote).toEqual({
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
  });
  it('takes the day range and volume from the daily bar', async () => {
    const snap = await provider(fakeAlpaca().fetch).getSnapshot('NVDA');
    expect(snap).toMatchObject({ dayHigh: 159.975, dayLow: 155.61, dayVolume: 4612926 });
  });
  it('returns null for a symbol absent from the snapshot', async () => {
    const p = provider(fakeAlpaca().fetch);
    expect(await p.getSnapshot('ZZZZ')).toBeNull();
    expect(await p.getBars('ZZZZ', '1W')).toBeNull();
  });
  it('returns ascending bars with t in UTC ms', async () => {
    const bars = await provider(fakeAlpaca().fetch).getBars('NVDA', '1M');
    expect(bars?.map((b) => b.t)).toEqual([
      Date.UTC(2026, 10, 27, 5),
      Date.UTC(2026, 10, 30, 5),
      Date.UTC(2026, 11, 1, 5),
    ]);
    expect(bars?.[0]).toEqual({ t: Date.UTC(2026, 10, 27, 5), o: 143.5, h: 149.9, l: 141.2, c: 148.1, v: 4100000 });
  });
  it('follows next_page_token and keeps only the last New York session for 1D', async () => {
    const { fetch, requests } = fakeAlpaca();
    const bars = await provider(fetch).getBars('NVDA', '1D');
    expect(requests).toHaveLength(2);
    expect(requests[1].url.searchParams.get('page_token')).toBe('TlZEQXxNfDE3OTU3ODU5MDAwMDAwMDAwMDA=');
    // 2026-12-01T00:55Z is 19:55 on Nov 30 in New York, so it is dropped with the Nov 30 bar.
    expect(bars?.map((b) => new Date(b.t).toISOString())).toEqual([
      '2026-12-01T14:30:00.000Z',
      '2026-12-01T14:35:00.000Z',
      '2026-12-01T20:55:00.000Z',
    ]);
  });
  it('sends feed=iex and both auth headers on every request', async () => {
    const { fetch, requests } = fakeAlpaca();
    const p = provider(fetch);
    await p.getSnapshot('NVDA');
    await p.getBars('NVDA', '1D');
    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (const r of requests) {
      expect(r.url.origin).toBe('https://data.alpaca.markets');
      expect(r.url.searchParams.get('feed')).toBe('iex');
      expect(r.headers).toEqual({ 'APCA-API-KEY-ID': 'key-id', 'APCA-API-SECRET-KEY': 'secret' });
    }
    const bars = requests.filter((r) => r.url.pathname === '/v2/stocks/bars');
    expect(bars.every((r) => r.url.searchParams.get('adjustment') === 'split' && r.url.searchParams.get('sort') === 'asc')).toBe(true);
  });
  it('requests the timeframe and start for each range', async () => {
    const cases = { '1D': ['5Min', 5], '1W': ['1Hour', 7], '1M': ['1Day', 31], '1Y': ['1Day', 366] } as const;
    for (const [range, [timeframe, days]] of Object.entries(cases)) {
      const { fetch, requests } = fakeAlpaca();
      await provider(fetch).getBars('NVDA', range as keyof typeof cases);
      expect(requests[0].url.searchParams.get('timeframe')).toBe(timeframe);
      expect(requests[0].url.searchParams.get('start')).toBe(new Date(NOW.getTime() - days * 86_400_000).toISOString());
    }
  });
});

describe('alpaca provider: failures', () => {
  it('retries a 503 once and succeeds', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ message: 'busy' }, 503)).mockResolvedValueOnce(json(bars1Day));
    const bars = await provider(fetch).getBars('NVDA', '1M');
    expect(bars).toHaveLength(3);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('honours Retry-After on 429', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(json({}, 429, { 'retry-after': '1' })).mockResolvedValueOnce(json(bars1Day));
    const pending = provider(fetch).getBars('NVDA', '1M');
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toHaveLength(3);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('throws UpstreamError on 401 without retrying', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ message: 'unauthorized' }, 401));
    const err = await provider(fetch).getBars('NVDA', '1M').catch((e) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.provider).toBe('alpaca');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('reports every HTTP attempt to onCall, retries included', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ message: 'busy' }, 503)).mockResolvedValueOnce(json(bars1Day));
    const calls: string[] = [];
    await createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now: () => NOW, onCall: (path) => calls.push(path) }).getBars('NVDA', '1M');
    expect(calls).toEqual(['/v2/stocks/bars', '/v2/stocks/bars']);
  });
  it('makes at most 3 attempts on repeated 5xx', async () => {
    const fetch = vi.fn().mockImplementation(async () => json({}, 500));
    await expect(provider(fetch).getBars('NVDA', '1M')).rejects.toBeInstanceOf(UpstreamError);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('aborts a hanging request at the 5 s timeout and gives up after 3 attempts', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    const result = provider(fetch).getBars('NVDA', '1M').catch((e) => e);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toBeInstanceOf(UpstreamError);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('throws UpstreamError on a body that is not JSON or not the expected shape', async () => {
    const notJson = vi.fn().mockResolvedValue(new Response('<html>', { status: 200 }));
    await expect(provider(notJson).getBars('NVDA', '1M')).rejects.toBeInstanceOf(UpstreamError);
    const wrongShape = vi.fn().mockResolvedValue(json({ bars: 'nope' }));
    await expect(provider(wrongShape).getBars('NVDA', '1M')).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe('alpaca provider: budget', () => {
  it('refuses before fetching once the budget is used, pages included', async () => {
    const { fetch, requests } = fakeAlpaca();
    const budget = createRateBudget({ perMinute: 2 });
    const p = createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now: () => NOW, budget });
    expect(await p.getBars('NVDA', '1D')).toHaveLength(3);
    const err = await p.getSnapshot('NVDA').catch((e) => e);
    expect(err).toBeInstanceOf(BudgetExceededError);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.provider).toBe('alpaca');
    expect(requests).toHaveLength(2);
  });
  it('does not retry a refusal, and counts every retry against the budget', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ message: 'busy' }, 503)).mockResolvedValueOnce(json(bars1Day));
    const budget = createRateBudget({ perMinute: 1 });
    const err = await createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now: () => NOW, budget }).getBars('NVDA', '1M').catch((e) => e);
    expect(err).toBeInstanceOf(BudgetExceededError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('logs one warning per window, not per refusal', async () => {
    let t = NOW.getTime();
    const budget = createRateBudget({ perMinute: 1, now: () => t });
    const warnings: string[] = [];
    const p = createAlpacaProvider({
      keyId: 'k', secretKey: 's', fetch: fakeAlpaca().fetch, now: () => new Date(t), budget,
      log: { warn: (_obj, msg) => warnings.push(msg) },
    });
    await p.getSnapshot('NVDA');
    for (let i = 0; i < 3; i++) await p.getSnapshot('NVDA').catch(() => {});
    expect(warnings).toEqual(['alpaca budget exhausted']);
    t += 60_000;
    await p.getSnapshot('NVDA');
    await p.getSnapshot('NVDA').catch(() => {});
    expect(warnings).toHaveLength(2);
  });
});

describe('alpaca provider: batching', () => {
  const FIVE = ['NVDA', 'AMD', 'AAPL', 'MSFT', 'TSLA'];

  it('five concurrent snapshot reads make one HTTP call', async () => {
    const { fetch, requests } = fakeAlpaca({ symbols: FIVE });
    const p = provider(fetch);
    const snaps = await Promise.all(FIVE.map((s) => p.getSnapshot(s)));
    expect(requests).toHaveLength(1);
    expect(requests[0].url.pathname).toBe('/v2/stocks/snapshots');
    expect(requests[0].url.searchParams.get('symbols')!.split(',').sort()).toEqual([...FIVE].sort());
    expect(snaps.map((s) => s?.quote.symbol)).toEqual(FIVE);
    expect(snaps.every((s) => s?.quote.price === 156.75)).toBe(true);
  });
  it('five concurrent 1D bars reads make one call', async () => {
    const { fetch, requests } = fakeAlpaca({ symbols: FIVE });
    const p = provider(fetch);
    const bars = await Promise.all(FIVE.map((s) => p.getBars(s, '1D')));
    // One request and its second page, both for all five symbols.
    expect(requests).toHaveLength(2);
    for (const r of requests) {
      expect(r.url.searchParams.get('timeframe')).toBe('5Min');
      expect(r.url.searchParams.get('symbols')!.split(',').sort()).toEqual([...FIVE].sort());
    }
    for (const b of bars) {
      expect(b?.map((x) => new Date(x.t).toISOString())).toEqual(['2026-12-01T14:30:00.000Z', '2026-12-01T14:35:00.000Z', '2026-12-01T20:55:00.000Z']);
    }
  });
  it('a missing symbol is null, the rest resolve', async () => {
    const { fetch, requests } = fakeAlpaca();
    const p = provider(fetch);
    const [nvda, zzzz, amd] = await Promise.all(['NVDA', 'ZZZZ', 'AMD'].map((s) => p.getSnapshot(s)));
    expect([nvda?.quote.symbol, zzzz, amd?.quote.symbol]).toEqual(['NVDA', null, 'AMD']);
    const [bars, none] = await Promise.all([p.getBars('NVDA', '1D'), p.getBars('ZZZZ', '1D')]);
    expect(bars).toHaveLength(3);
    expect(none).toBeNull();
    expect(requests).toHaveLength(3);
  });
  it('one batch takes one budget token', async () => {
    const { fetch, requests } = fakeAlpaca({ symbols: FIVE });
    const calls: string[] = [];
    const budget = createRateBudget({ perMinute: 1 });
    const p = createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now: () => NOW, budget, onCall: (path) => calls.push(path) });
    expect((await Promise.all(FIVE.map((s) => p.getSnapshot(s)))).every((s) => s !== null)).toBe(true);
    const refused = await Promise.all(FIVE.map((s) => p.getSnapshot(s).catch((e) => e)));
    expect(refused.every((e) => e instanceof BudgetExceededError)).toBe(true);
    expect(calls).toEqual(['/v2/stocks/snapshots']);
    expect(requests).toHaveLength(1);
  });
  it('a failed batch rejects every caller with the same UpstreamError', async () => {
    const fetch = vi.fn().mockImplementation(async () => json({}, 500));
    const p = provider(fetch);
    const errors = await Promise.all(FIVE.map((s) => p.getSnapshot(s).catch((e) => e)));
    expect(errors[0]).toBeInstanceOf(UpstreamError);
    expect(errors.every((e) => e === errors[0])).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3); // one batch, retried twice
  });
  it('splits more than 100 symbols into chunks of 100', async () => {
    const symbols = Array.from({ length: 250 }, (_, i) => `S${i}`);
    const { fetch, requests } = fakeAlpaca({ symbols });
    const p = provider(fetch);
    const snaps = await Promise.all(symbols.map((s) => p.getSnapshot(s)));
    expect(requests.map((r) => r.url.searchParams.get('symbols')!.split(',').length)).toEqual([100, 100, 50]);
    expect(snaps.map((s) => s?.quote.symbol)).toEqual(symbols);
  });
  it('a read after the window starts a new batch', async () => {
    const { fetch, requests } = fakeAlpaca();
    const p = provider(fetch);
    await p.getSnapshot('NVDA');
    await p.getSnapshot('AMD');
    expect(requests.map((r) => r.url.searchParams.get('symbols'))).toEqual(['NVDA', 'AMD']);
  });
});

describe('alpaca provider: per-symbol validation and body timeout', () => {
  // A 200 whose body never finishes; it errors only once the request is aborted.
  const stalledBody = (_url: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start: (c) => init?.signal?.addEventListener('abort', () => c.error(new Error('aborted'))),
        }),
        { status: 200 },
      ),
    );

  it('one incomplete symbol does not fail its snapshot batch', async () => {
    const { fetch, requests } = fakeAlpaca({ symbols: ['AAPL'], override: { NEWIPO: (s) => ({ ...(s as object), dailyBar: null }) } });
    const p = provider(fetch);
    const [nvda, aapl, newipo] = await Promise.all(['NVDA', 'AAPL', 'NEWIPO'].map((s) => p.getSnapshot(s)));
    expect(requests).toHaveLength(1);
    expect(requests[0].url.pathname).toBe('/v2/stocks/snapshots');
    expect([nvda?.quote.symbol, aapl?.quote.symbol]).toEqual(['NVDA', 'AAPL']);
    expect(newipo).toBeNull();
  });
  it('a malformed symbol rejects only its own caller', async () => {
    const malformed = (s: unknown) => {
      const snap = s as { latestTrade: object };
      return { ...snap, latestTrade: { ...snap.latestTrade, p: '156.75' } };
    };
    const { fetch, requests } = fakeAlpaca({ symbols: ['AAPL'], override: { NEWIPO: malformed } });
    const p = provider(fetch);
    const [nvda, aapl, newipo] = await Promise.all(['NVDA', 'AAPL', 'NEWIPO'].map((s) => p.getSnapshot(s).catch((e) => e)));
    expect([nvda?.quote.symbol, aapl?.quote.symbol]).toEqual(['NVDA', 'AAPL']);
    expect(newipo).toBeInstanceOf(UpstreamError);
    expect(newipo.message).toBe('alpaca /v2/stocks/snapshots: unexpected shape for NEWIPO');
    expect(requests).toHaveLength(1);
  });
  it('1D bars are validated per symbol', async () => {
    const { fetch, requests } = fakeAlpaca({ symbols: ['AAPL'], override: { NEWIPO: () => null, BAD: () => [{ t: 1 }] } });
    const p = provider(fetch);
    const [nvda, aapl, newipo, bad] = await Promise.all(['NVDA', 'AAPL', 'NEWIPO', 'BAD'].map((s) => p.getBars(s, '1D').catch((e) => e)));
    const session = ['2026-12-01T14:30:00.000Z', '2026-12-01T14:35:00.000Z', '2026-12-01T20:55:00.000Z'];
    expect(nvda.map((b: { t: number }) => new Date(b.t).toISOString())).toEqual(session);
    expect(aapl.map((b: { t: number }) => new Date(b.t).toISOString())).toEqual(session);
    expect(newipo).toBeNull();
    expect(bad).toBeInstanceOf(UpstreamError);
    expect(bad.message).toBe('alpaca /v2/stocks/bars: unexpected shape for BAD');
    // One request and its second page, for all four symbols.
    expect(requests).toHaveLength(2);
    expect(requests[0].url.searchParams.get('symbols')!.split(',').sort()).toEqual(['AAPL', 'BAD', 'NEWIPO', 'NVDA']);
  });
  it('a stalled body aborts at the timeout', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(stalledBody);
    const p = provider(fetch);
    let settled = 0;
    const results = ['NVDA', 'AAPL'].map((s) =>
      p.getSnapshot(s).then(
        (v) => ((settled++), v),
        (e) => ((settled++), e),
      ),
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    const [nvda, aapl] = await Promise.all(results);
    expect(nvda).toBeInstanceOf(UpstreamError);
    expect(nvda.message).toBe('alpaca /v2/stocks/snapshots: timed out after 5000 ms');
    expect(aapl).toBe(nvda);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('a stalled body does not leave the cache key in flight', async () => {
    vi.useFakeTimers();
    let stall = true;
    const good = fakeAlpaca().fetch;
    const fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => (stall ? stalledBody(url, init) : good(url, init)));
    const p = provider(fetch);
    const store = new MemoryCacheStore();
    const read = () => cached(store, keys.snapshot('NVDA'), 5, () => p.getSnapshot('NVDA')).catch((e) => e);

    const first = read();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await first).toBeInstanceOf(UpstreamError);
    expect(fetch).toHaveBeenCalledTimes(3);

    // A new read starts a new fetch rather than awaiting a stuck one.
    const second = read();
    await vi.advanceTimersByTimeAsync(10);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await second).toBeInstanceOf(UpstreamError);

    // Seeded with a good value, a stalled refresh past the TTL serves it as stale.
    stall = false;
    const seeded = read();
    await vi.advanceTimersByTimeAsync(10);
    expect(await seeded).toMatchObject({ stale: false, value: { quote: { symbol: 'NVDA' } } });
    stall = true;
    await vi.advanceTimersByTimeAsync(6000);
    const stale = read();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stale).toMatchObject({ stale: true, value: { quote: { symbol: 'NVDA' } } });
  });
});

describe('alpaca provider: per-symbol snapshot validation table', () => {
  type Raw = Record<string, unknown> & { latestTrade: Record<string, unknown>; dailyBar: Record<string, unknown> };
  const without = (s: Raw, field: string) => Object.fromEntries(Object.entries(s).filter(([k]) => k !== field));
  // Each case rewrites TEST's snapshot; NVDA, a complete neighbour, is in the same batch.
  const CASES: { name: string; override: (s: Raw) => unknown; expected: 'snapshot' | 'null' | 'error' }[] = [
    { name: 'complete', override: (s) => s, expected: 'snapshot' },
    { name: 'latestTrade null', override: (s) => ({ ...s, latestTrade: null }), expected: 'null' },
    { name: 'dailyBar null', override: (s) => ({ ...s, dailyBar: null }), expected: 'null' },
    { name: 'prevDailyBar null', override: (s) => ({ ...s, prevDailyBar: null }), expected: 'null' },
    { name: 'latestTrade missing', override: (s) => without(s, 'latestTrade'), expected: 'null' },
    { name: 'dailyBar missing', override: (s) => without(s, 'dailyBar'), expected: 'null' },
    { name: 'prevDailyBar missing', override: (s) => without(s, 'prevDailyBar'), expected: 'null' },
    { name: 'latestTrade.p a string', override: (s) => ({ ...s, latestTrade: { ...s.latestTrade, p: '156.75' } }), expected: 'error' },
    { name: 'dailyBar.c null', override: (s) => ({ ...s, dailyBar: { ...s.dailyBar, c: null } }), expected: 'error' },
    { name: 'extra fields', override: (s) => ({ ...s, extra: { x: 1 }, latestTrade: { ...s.latestTrade, extra: true } }), expected: 'snapshot' },
    { name: 'snapshot null', override: () => null, expected: 'null' },
    { name: 'symbol absent', override: () => undefined, expected: 'null' },
  ];

  it.each(CASES)('$name → $expected, the neighbour resolves', async ({ override, expected }) => {
    const { fetch, requests } = fakeAlpaca({ override: { TEST: (s) => override(s as Raw) } });
    const p = provider(fetch);
    const [nvda, test] = await Promise.all(['NVDA', 'TEST'].map((s) => p.getSnapshot(s).catch((e) => e)));
    expect(nvda?.quote.symbol).toBe('NVDA');
    expect(requests).toHaveLength(1);
    if (expected === 'snapshot') expect(test?.quote.symbol).toBe('TEST');
    if (expected === 'null') expect(test).toBeNull();
    if (expected === 'error') expect(test).toBeInstanceOf(UpstreamError);
  });
});

describe('alpaca assets provider', () => {
  const assets = (fetch: typeof globalThis.fetch) =>
    createAlpacaAssetsProvider({ keyId: 'k', secretKey: 's', baseUrl: 'https://paper-api.alpaca.markets', fetch });

  it('keeps tradable, non-OTC rows as symbol and name', async () => {
    const list = await assets(fakeAlpaca().fetch).listAssets();
    expect(list).toHaveLength(18);
    expect(list).toContainEqual({ symbol: 'COST', name: 'Costco Wholesale Corporation Common Stock' });
    expect(list.map((a) => a.symbol)).not.toContain('OTCX');
    expect(list.map((a) => a.symbol)).not.toContain('HALT');
  });
  it('throws UpstreamError on a wrong shape or a 401', async () => {
    await expect(assets(async () => json({ assets: [] })).listAssets()).rejects.toBeInstanceOf(UpstreamError);
    await expect(assets(async () => json({ message: 'forbidden' }, 401)).listAssets()).rejects.toThrow('HTTP 401');
  });
});
