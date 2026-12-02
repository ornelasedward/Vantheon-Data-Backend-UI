import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError } from '../errors';
import { createAlpacaProvider, isMarketOpen } from './alpaca';
import bars1Day from './__fixtures__/alpaca/bars-1day.json';
import barsEmpty from './__fixtures__/alpaca/bars-empty.json';
import bars5MinPage1 from './__fixtures__/alpaca/bars-5min-page1.json';
import bars5MinPage2 from './__fixtures__/alpaca/bars-5min-page2.json';
import snapshotsNvda from './__fixtures__/alpaca/snapshots-nvda.json';

// Tuesday 2026-12-01 22:00 UTC = 17:00 New York, after the close.
const NOW = new Date('2026-12-01T22:00:00Z');

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// Fake Alpaca: answers from the recorded JSON by path, timeframe and page token; records every request.
function fakeAlpaca() {
  const requests: { url: URL; headers: Record<string, string> }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, headers: init?.headers as Record<string, string> });
    const symbols = url.searchParams.get('symbols');
    if (url.pathname === '/v2/stocks/snapshots') return json(symbols === 'NVDA' ? snapshotsNvda : {});
    if (symbols !== 'NVDA') return json(barsEmpty);
    if (url.searchParams.get('timeframe') === '5Min')
      return json(url.searchParams.get('page_token') ? bars5MinPage2 : bars5MinPage1);
    return json(bars1Day);
  });
  return { fetch, requests };
}

const provider = (fetch: typeof globalThis.fetch) =>
  createAlpacaProvider({ keyId: 'key-id', secretKey: 'secret', fetch, now: () => NOW });

afterEach(() => {
  vi.useRealTimers();
});

describe('alpaca provider: mapping', () => {
  it('maps the snapshot to a Quote', async () => {
    const view = await provider(fakeAlpaca().fetch).getSymbolView('NVDA', '1M');
    expect(view?.quote).toEqual({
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
  it('builds stats from the daily bar and the 1Y bars', async () => {
    const view = await provider(fakeAlpaca().fetch).getSymbolView('NVDA', '1M');
    expect(view?.stats).toEqual([
      { label: 'Day high', value: 159.975, unit: 'USD' },
      { label: 'Day low', value: 155.61, unit: 'USD' },
      { label: '24h volume', value: 4612926 },
      { label: '52w high', value: 159.975, unit: 'USD' },
      { label: '52w low', value: 141.2, unit: 'USD' },
    ]);
    expect(view?.summary.text).toContain('NVIDIA Corp. is up 2.86% today at');
  });
  it('returns null for a symbol absent from the snapshot', async () => {
    const p = provider(fakeAlpaca().fetch);
    expect(await p.getSymbolView('ZZZZ', '1M')).toBeNull();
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
    await provider(fetch).getSymbolView('NVDA', '1D');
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

describe('isMarketOpen', () => {
  it('is true only on weekdays 09:30-16:00 New York', () => {
    expect(isMarketOpen(new Date('2026-12-01T14:29:00Z'))).toBe(false); // Tue 09:29
    expect(isMarketOpen(new Date('2026-12-01T14:30:00Z'))).toBe(true); // Tue 09:30
    expect(isMarketOpen(new Date('2026-12-01T20:59:00Z'))).toBe(true); // Tue 15:59
    expect(isMarketOpen(new Date('2026-12-01T21:00:00Z'))).toBe(false); // Tue 16:00
    expect(isMarketOpen(new Date('2026-12-05T15:00:00Z'))).toBe(false); // Sat 10:00
  });
});
