import { describe, expect, it } from 'vitest';
import { Candle } from '@/lib/candles';
import { SymbolView } from '@/lib/symbol-view';
import { MemoryCacheStore } from './cache/store';
import { UpstreamError } from './errors';
import { fixtureProvider, type MarketProvider } from './providers/fixture';
import { buildApp } from './server';

const config = { API_PORT: 0, CORS_ORIGIN: 'http://localhost:3000' };

// Fixture provider with call counting and a switchable failure.
function fakeProvider(name = 'fixture') {
  const fake = {
    calls: 0,
    fail: null as Error | null,
    name,
    async getSymbolView(symbol, range) {
      fake.calls++;
      if (fake.fail) throw fake.fail;
      return fixtureProvider.getSymbolView(symbol, range);
    },
    async getBars(symbol, range) {
      fake.calls++;
      if (fake.fail) throw fake.fail;
      return fixtureProvider.getBars(symbol, range);
    },
  } satisfies MarketProvider & { calls: number; fail: Error | null };
  return fake;
}

const app = (deps: Parameters<typeof buildApp>[0] = {}) => buildApp({ config, ...deps });

function expectErrorBody(body: Record<string, unknown>, code: string) {
  expect(body.code).toBe(code);
  expect(typeof body.message).toBe('string');
  expect(body).not.toHaveProperty('stack');
}

describe('GET /api/symbols/:symbol', () => {
  it('returns a schema-valid view for a known symbol', async () => {
    const res = await (await app()).inject('/api/symbols/NVDA?range=1M');
    expect(res.statusCode).toBe(200);
    expect(SymbolView.parse(res.json()).range).toBe('1M');
    expect(res.headers['cache-control']).toBe('public, s-maxage=5, stale-while-revalidate=30');
  });
  it('defaults the range to 1M and accepts a lowercase symbol', async () => {
    const res = await (await app()).inject('/api/symbols/nvda');
    expect(res.statusCode).toBe(200);
    const view = SymbolView.parse(res.json());
    expect(view.range).toBe('1M');
    expect(view.quote.symbol).toBe('NVDA');
  });
  it('rejects a bad range with 400 INVALID_RANGE', async () => {
    const res = await (await app()).inject('/api/symbols/NVDA?range=5Y');
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'INVALID_RANGE');
  });
  it('rejects a bad symbol with 400 INVALID_SYMBOL', async () => {
    const res = await (await app()).inject('/api/symbols/%24%24');
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'INVALID_SYMBOL');
  });
  it('returns 404 SYMBOL_NOT_FOUND for an unknown symbol', async () => {
    const res = await (await app()).inject('/api/symbols/ZZZZ');
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'SYMBOL_NOT_FOUND');
    expect(res.headers['cache-control']).toBeUndefined();
  });
});

describe('GET /api/symbols/:symbol/bars', () => {
  it('returns the bars for a range', async () => {
    const res = await (await app()).inject('/api/symbols/NVDA/bars?range=1W');
    expect(res.statusCode).toBe(200);
    expect(Candle.array().parse(res.json())).toHaveLength(168);
    expect(res.headers['cache-control']).toBe('public, s-maxage=300, stale-while-revalidate=3600');
  });
  it('uses the short cache for 1D', async () => {
    const res = await (await app()).inject('/api/symbols/NVDA/bars?range=1D');
    expect(res.headers['cache-control']).toBe('public, s-maxage=60, stale-while-revalidate=300');
  });
  it('rejects a bad range with 400 and an unknown symbol with 404', async () => {
    const a = await app();
    expectErrorBody((await a.inject('/api/symbols/NVDA/bars?range=5Y')).json(), 'INVALID_RANGE');
    const res = await a.inject('/api/symbols/ZZZZ/bars?range=1W');
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'SYMBOL_NOT_FOUND');
  });
});

describe('POST /api/chat', () => {
  const post = async (payload: string, contentType = 'application/json') =>
    (await app()).inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': contentType }, payload });

  it('answers with a view for a symbol question', async () => {
    const res = await post(JSON.stringify({ message: 'how is NVDA doing?' }));
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(body.text).toContain('NVIDIA');
    expect(SymbolView.parse(body.view).quote.symbol).toBe('NVDA');
  });
  it('rejects a missing message with 400 INVALID_BODY', async () => {
    const res = await post('{}');
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'INVALID_BODY');
  });
  it('rejects malformed JSON with 400 INVALID_BODY', async () => {
    const res = await post('{bad');
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'INVALID_BODY');
  });
  it('rejects an unsupported content type with 400 INVALID_BODY', async () => {
    const res = await post('<message/>', 'application/xml');
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'INVALID_BODY');
  });
});

describe('health and unknown routes', () => {
  it('GET /health is ok', async () => {
    const res = await (await app()).inject('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });
  it('an unknown route is 404 NOT_FOUND', async () => {
    const res = await (await app()).inject('/api/nope');
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'NOT_FOUND');
  });
});

describe('symbol cache and provider failures', () => {
  it('makes one provider call for two view requests inside 5 s', async () => {
    const provider = fakeProvider();
    const a = await app({ provider });
    await a.inject('/api/symbols/NVDA');
    await a.inject('/api/symbols/NVDA');
    expect(provider.calls).toBe(1);
  });
  it('makes one provider call for 10 concurrent misses', async () => {
    const provider = fakeProvider();
    const a = await app({ provider });
    const res = await Promise.all(Array.from({ length: 10 }, () => a.inject('/api/symbols/NVDA/bars?range=1M')));
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
    expect(provider.calls).toBe(1);
  });
  it('calls the provider again after the TTL', async () => {
    let now = 0;
    const provider = fakeProvider();
    const a = await app({ provider, store: new MemoryCacheStore(() => now) });
    await a.inject('/api/symbols/NVDA');
    now = 5_000;
    await a.inject('/api/symbols/NVDA');
    expect(provider.calls).toBe(2);
  });
  it('serves the last-good view with stale: true when the provider fails', async () => {
    let now = 0;
    const provider = fakeProvider();
    const a = await app({ provider, store: new MemoryCacheStore(() => now) });
    expect((await a.inject('/api/symbols/NVDA')).json().stale).toBe(false);
    now = 5_000;
    provider.fail = new UpstreamError('fixture down');
    const res = await a.inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(200);
    expect(SymbolView.parse(res.json()).stale).toBe(true);
  });
  it('returns 502 FIXTURE_UPSTREAM when the provider fails with no last-good', async () => {
    const provider = fakeProvider();
    provider.fail = new UpstreamError('fixture down');
    const res = await (await app({ provider })).inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(502);
    expectErrorBody(res.json(), 'FIXTURE_UPSTREAM');
  });
  it('names the failing provider in the 502 code: ALPACA_UPSTREAM', async () => {
    const provider = fakeProvider('alpaca');
    provider.fail = new UpstreamError('alpaca down', 'alpaca');
    const res = await (await app({ provider })).inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(502);
    expectErrorBody(res.json(), 'ALPACA_UPSTREAM');
  });
  it('serves the last-good view with stale: true when the Alpaca provider fails', async () => {
    let now = 0;
    const provider = fakeProvider('alpaca');
    const a = await app({ provider, store: new MemoryCacheStore(() => now) });
    expect((await a.inject('/api/symbols/NVDA')).statusCode).toBe(200);
    now = 5_000;
    provider.fail = new UpstreamError('alpaca down', 'alpaca');
    const res = await a.inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(200);
    expect(SymbolView.parse(res.json()).stale).toBe(true);
  });
  it('chat builds its card through the symbols service, sharing its cache', async () => {
    const provider = fakeProvider();
    const a = await app({ provider });
    await a.inject('/api/symbols/NVDA');
    const res = await a.inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload: { message: 'how is NVDA doing?' } });
    expect(SymbolView.parse(res.json().view).quote.symbol).toBe('NVDA');
    expect(provider.calls).toBe(1);
  });
  it('chat falls back to the fixture view when the provider fails with no last-good', async () => {
    const provider = fakeProvider('alpaca');
    provider.fail = new UpstreamError('alpaca down', 'alpaca');
    const res = await (await app({ provider })).inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload: { message: 'how is NVDA doing?' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().view.quote.source).toBe('fixture');
  });
  it('returns 500 INTERNAL with a traceId for a plain bug', async () => {
    const provider = fakeProvider();
    provider.fail = new TypeError('boom');
    const res = await (await app({ provider })).inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(500);
    const body = res.json();
    expectErrorBody(body, 'INTERNAL');
    expect(typeof body.traceId).toBe('string');
    expect(JSON.stringify(body)).not.toContain('boom');
  });
});
