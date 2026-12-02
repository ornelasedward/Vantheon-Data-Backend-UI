import { describe, expect, it } from 'vitest';
import { Candle, type Range } from '@/lib/candles';
import { Conversation } from '@/lib/conversation';
import { SymbolView } from '@/lib/symbol-view';
import { MemoryCacheStore } from './cache/store';
import { UpstreamError } from './errors';
import { fakeAlpaca } from './providers/__fixtures__/alpaca/fake';
import { createAlpacaProvider } from './providers/alpaca';
import { createRateBudget } from './providers/budget';
import { fixtureProvider, type MarketProvider } from './providers/fixture';
import { createRouterProvider } from './providers/router';
import { buildApp } from './server';

const config = {
  API_PORT: 0,
  CORS_ORIGIN: 'http://localhost:3000',
  DATABASE_PATH: ':memory:',
  RATE_LIMIT_SYMBOLS_PER_MINUTE: 120,
  CACHE_MAX_ENTRIES: 2000,
  LAST_GOOD_MAX_ENTRIES: 2000,
};

// Fixture provider with per-method call counting and a switchable failure.
function fakeProvider(name = 'fixture') {
  const fake = {
    calls: { snapshot: 0, bars: 0 },
    fail: null as Error | null,
    name,
    async getSnapshot(symbol: string) {
      fake.calls.snapshot++;
      if (fake.fail) throw fake.fail;
      return fixtureProvider.getSnapshot(symbol);
    },
    async getBars(symbol: string, range: Range) {
      fake.calls.bars++;
      if (fake.fail) throw fake.fail;
      return fixtureProvider.getBars(symbol, range);
    },
  } satisfies MarketProvider & { calls: { snapshot: number; bars: number }; fail: Error | null };
  return fake;
}

// One clock for the cache store and the service. Starts Tue 2026-12-01 10:00 New York (market open).
function clock() {
  const c = { t: Date.parse('2026-12-01T15:00:00Z') };
  return { c, store: new MemoryCacheStore(() => c.t), now: () => new Date(c.t) };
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

describe('conversations', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const chat = (a: Awaited<ReturnType<typeof app>>, payload: Record<string, unknown>) =>
    a.inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload });

  it('POST /api/chat twice continues one conversation', async () => {
    const a = await app();
    const first = await chat(a, { message: 'how is NVDA doing?' });
    expect(first.statusCode).toBe(200);
    const { conversationId, messageId } = first.json();
    expect(conversationId).toMatch(UUID);
    expect(messageId).toMatch(UUID);
    const second = await chat(a, { message: 'and TSLA?', conversationId });
    expect(second.statusCode).toBe(200);
    expect(second.headers['cache-control']).toBe('no-store');
    expect(second.json().conversationId).toBe(conversationId);

    const res = await a.inject(`/api/conversations/${conversationId}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const conversation = Conversation.parse(res.json());
    expect(conversation.messages.map((m) => m.role)).toEqual(['user', 'agent', 'user', 'agent']);
    expect(conversation.messages[1].id).toBe(messageId);
    expect(conversation.messages[1].view).toEqual(first.json().view);
    expect(conversation.messages[3].view?.quote.symbol).toBe('TSLA');
  });
  it('POST with an unknown conversationId is 404 CONVERSATION_NOT_FOUND', async () => {
    const res = await chat(await app(), { message: 'hi', conversationId: '00000000-0000-4000-8000-000000000000' });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'CONVERSATION_NOT_FOUND');
  });
  it('POST with a conversationId that is not a uuid is 400 INVALID_BODY', async () => {
    const res = await chat(await app(), { message: 'hi', conversationId: 'abc' });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'INVALID_BODY');
  });
  it('GET /api/conversations/:id rejects a bad id with 400 INVALID_ID and an unknown one with 404', async () => {
    const a = await app();
    const bad = await a.inject('/api/conversations/abc');
    expect(bad.statusCode).toBe(400);
    expectErrorBody(bad.json(), 'INVALID_ID');
    const missing = await a.inject('/api/conversations/00000000-0000-4000-8000-000000000000');
    expect(missing.statusCode).toBe(404);
    expectErrorBody(missing.json(), 'CONVERSATION_NOT_FOUND');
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
  it('makes one snapshot call and one call per bars range for two view requests inside 5 s', async () => {
    const provider = fakeProvider();
    const { store, now } = clock();
    const a = await app({ provider, store, now });
    await a.inject('/api/symbols/NVDA');
    await a.inject('/api/symbols/NVDA');
    expect(provider.calls).toEqual({ snapshot: 1, bars: 2 });
  });
  it('makes one provider call for 10 concurrent misses', async () => {
    const provider = fakeProvider();
    const a = await app({ provider });
    const res = await Promise.all(Array.from({ length: 10 }, () => a.inject('/api/symbols/NVDA/bars?range=1M')));
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
    expect(provider.calls.bars).toBe(1);
  });
  it('calls the snapshot again after its TTL, and not the bars', async () => {
    const provider = fakeProvider();
    const { c, store, now } = clock();
    const a = await app({ provider, store, now });
    await a.inject('/api/symbols/NVDA');
    c.t += 5_000;
    await a.inject('/api/symbols/NVDA');
    expect(provider.calls).toEqual({ snapshot: 2, bars: 2 });
  });
  it('serves the last-good snapshot with stale: true when the provider fails, with no bars call', async () => {
    const provider = fakeProvider();
    const { c, store, now } = clock();
    const a = await app({ provider, store, now });
    expect((await a.inject('/api/symbols/NVDA')).json().stale).toBe(false);
    c.t += 5_000;
    provider.fail = new UpstreamError('fixture down');
    const res = await a.inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(200);
    expect(SymbolView.parse(res.json()).stale).toBe(true);
    expect(provider.calls).toEqual({ snapshot: 2, bars: 2 });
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
    const provider = fakeProvider('alpaca');
    const { c, store, now } = clock();
    const a = await app({ provider, store, now });
    expect((await a.inject('/api/symbols/NVDA')).statusCode).toBe(200);
    c.t += 5_000;
    provider.fail = new UpstreamError('alpaca down', 'alpaca');
    const res = await a.inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(200);
    expect(SymbolView.parse(res.json()).stale).toBe(true);
    expect(provider.calls.bars).toBe(2);
  });
  it('chat builds its card through the symbols service, sharing its cache', async () => {
    const provider = fakeProvider();
    const { store, now } = clock();
    const a = await app({ provider, store, now });
    await a.inject('/api/symbols/NVDA');
    const res = await a.inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload: { message: 'how is NVDA doing?' } });
    expect(SymbolView.parse(res.json().view).quote.symbol).toBe('NVDA');
    expect(provider.calls).toEqual({ snapshot: 1, bars: 2 });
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

describe('rate limit on /api/symbols/*', () => {
  const get = (a: Awaited<ReturnType<typeof app>>, url: string, remoteAddress = '1.1.1.1') => a.inject({ url, remoteAddress });

  it('shares one bucket per IP across both routes and answers 429 RATE_LIMITED with Retry-After', async () => {
    const a = await app({ config: { ...config, RATE_LIMIT_SYMBOLS_PER_MINUTE: 3 } });
    for (const url of ['/api/symbols/NVDA', '/api/symbols/NVDA/bars', '/api/symbols/NVDA']) {
      expect((await get(a, url)).statusCode).toBe(200);
    }
    const res = await get(a, '/api/symbols/NVDA/bars');
    expect(res.statusCode).toBe(429);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['code', 'message', 'retryAfterSeconds']);
    expect(body.code).toBe('RATE_LIMITED');
    expect(typeof body.message).toBe('string');
    expect(Number.isInteger(body.retryAfterSeconds)).toBe(true);
    expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(res.headers['retry-after']).toBe(String(body.retryAfterSeconds));

    expect((await get(a, '/api/symbols/NVDA', '2.2.2.2')).statusCode).toBe(200);
    expect((await get(a, '/health')).statusCode).not.toBe(429);
    const chat = await a.inject({
      method: 'POST', url: '/api/chat', remoteAddress: '1.1.1.1',
      headers: { 'content-type': 'application/json' }, payload: { message: 'how is NVDA doing?' },
    });
    expect(chat.statusCode).not.toBe(429);
  });
  it('allows 120 per minute by default and rejects the 121st', async () => {
    const a = await app();
    for (let i = 0; i < 120; i++) expect((await get(a, '/api/symbols/NVDA')).statusCode).toBe(200);
    expect((await get(a, '/api/symbols/NVDA')).statusCode).toBe(429);
  });
});

describe('alpaca budget exhausted', () => {
  it('serves the last-good view as stale, and 502 ALPACA_UPSTREAM for a symbol with no last-good', async () => {
    const { c, store, now } = clock();
    const fake = fakeAlpaca();
    // A cold NVDA view costs 3 calls: snapshot, 1M bars, 1Y bars.
    const budget = createRateBudget({ perMinute: 3, now: () => c.t });
    const provider = createRouterProvider(createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch: fake.fetch, now, budget }));
    const a = await app({ provider, store, now });
    const warm = await a.inject('/api/symbols/NVDA');
    expect(warm.statusCode).toBe(200);
    expect(warm.json().stale).toBe(false);
    expect(budget.used()).toBe(3);

    c.t += 5_000;
    const res = await a.inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(200);
    expect(SymbolView.parse(res.json()).stale).toBe(true);
    expect(fake.requests).toHaveLength(3);

    const cold = await a.inject('/api/symbols/AAPL');
    expect(cold.statusCode).toBe(502);
    expectErrorBody(cold.json(), 'ALPACA_UPSTREAM');
    expect(fake.requests).toHaveLength(3);
  });
});
