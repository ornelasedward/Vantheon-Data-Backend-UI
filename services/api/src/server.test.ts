import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Candle, type Range } from '@/lib/candles';
import { Conversation } from '@/lib/conversation';
import { SymbolView } from '@/lib/symbol-view';
import { Watchlist } from '@/lib/watchlist';
import { MemoryCacheStore } from './cache/store';
import { SNAPSHOT_GRACE, SNAPSHOT_TTL } from './services/symbols';
import { openDatabase } from './db/client';
import { UpstreamError } from './errors';
import { fakeAlpaca, json } from './providers/__fixtures__/alpaca/fake';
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
  TRUST_PROXY: 'off' as const,
  CACHE_MAX_ENTRIES: 2000,
  LAST_GOOD_MAX_ENTRIES: 2000,
  ALPACA_TRADING_URL: 'https://paper-api.alpaca.markets',
  ALPACA_STREAM_URL: 'wss://stream.data.alpaca.markets/v2/iex',
  ALPACA_STREAM_MAX_SYMBOLS: 30,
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Captures the app's pino lines (info and up) as parsed objects.
function logCapture() {
  const lines: Record<string, unknown>[] = [];
  return { lines, logStream: { write: (line: string) => void lines.push(JSON.parse(line)) } };
}
const atLevel = (lines: Record<string, unknown>[], level: number) => lines.filter((l) => l.level === level);
const ERROR = 50;
const WARN = 40;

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

describe('POST /api/chat: any US stock', () => {
  // Keys set, Alpaca (market data and the asset list) answered by the fake, no stream.
  const alpacaApp = () =>
    app({ config: { ...config, ALPACA_API_KEY_ID: 'k', ALPACA_API_SECRET_KEY: 's' }, fetch: fakeAlpaca().fetch, stream: null });
  const say = async (a: Awaited<ReturnType<typeof app>>, message: string) =>
    (await a.inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload: { message } })).json();
  const HELP = 'I can look up a stock or crypto price. Try “how is NVDA doing?”';

  it('answers a non-fixture stock with its card and company name', async () => {
    const res = await (await alpacaApp()).inject({
      method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload: { message: 'how is AMD doing' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const view = SymbolView.parse(body.view);
    expect(view.quote.symbol).toBe('AMD');
    expect(view.quote.name).toBe('Advanced Micro Devices, Inc.');
    expect(view.quote.source).toBe('alpaca-iex');
    expect(body.text.startsWith('Advanced Micro Devices, Inc. is ')).toBe(true);
  });
  it('says it could not find an unknown ticker, without a card', async () => {
    const body = await say(await alpacaApp(), 'ZZZZ');
    expect(body.text).toBe("I couldn't find ZZZZ.");
    expect(body.view).toBeUndefined();
  });
  it('answers help text when the message names no symbol', async () => {
    const body = await say(await alpacaApp(), 'is it a good day');
    expect(body.text).toBe(HELP);
    expect(body.view).toBeUndefined();
  });
  it('keeps the fixture behaviour without keys', async () => {
    const a = await app({ provider: fixtureProvider });
    expect(SymbolView.parse((await say(a, 'how is NVDA doing')).view).quote.name).toBe('NVIDIA Corp.');
    const amd = await say(a, 'AMD');
    expect(amd.text).toBe(HELP);
    expect(amd.view).toBeUndefined();
  });
});

describe('conversations', () => {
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
  it('GET /api/conversations/:id answers 200 with a corrupted card', async () => {
    const db = openDatabase(':memory:');
    const { lines, logStream } = logCapture();
    const a = await app({ db, logStream });
    const first = (await chat(a, { message: 'how is NVDA doing?' })).json();
    await chat(a, { message: 'and TSLA?', conversationId: first.conversationId });
    db.prepare("UPDATE messages SET card_json = json_remove(card_json, '$.summary') WHERE id = ?").run(first.messageId);

    const res = await a.inject(`/api/conversations/${first.conversationId}`);
    expect(res.statusCode).toBe(200);
    const conversation = Conversation.parse(res.json());
    expect(conversation.messages).toHaveLength(4);
    expect(conversation.messages[1]).toMatchObject({ id: first.messageId, text: first.text });
    expect(conversation.messages[1].view).toBeUndefined();
    expect(conversation.messages[1].quote).toBeUndefined();
    expect(conversation.messages[3].view?.quote.symbol).toBe('TSLA');
    expect(atLevel(lines, WARN)).toEqual([expect.objectContaining({ messageId: first.messageId, cardType: 'view' })]);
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

describe('GET /api/watchlists/default', () => {
  it('returns the seeded list, private and never stored by a shared cache', async () => {
    const res = await (await app()).inject('/api/watchlists/default');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const list = Watchlist.parse(res.json());
    expect(list.items.map((i) => i.symbol)).toEqual(['NVDA', 'AAPL', 'TSLA', 'MSFT', 'AMZN']);
    expect(list.items.every((i) => i.quote !== null)).toBe(true);
  });
});

describe('compression and ETags', () => {
  const VIEW_1Y = '/api/symbols/NVDA?range=1Y';
  const ETAG_ROUTES = [
    ['/api/symbols/NVDA?range=1M', 'public, s-maxage=5, stale-while-revalidate=30'],
    ['/api/symbols/NVDA/bars?range=1W', 'public, s-maxage=300, stale-while-revalidate=3600'],
    ['/api/watchlists/default', 'private, no-store'],
  ] as const;

  it('gzip: 1Y view is compressed and decodes to the uncompressed body', async () => {
    const a = await app();
    const plain = await a.inject(VIEW_1Y);
    const gz = await a.inject({ url: VIEW_1Y, headers: { 'accept-encoding': 'gzip' } });
    expect(gz.statusCode).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers.vary).toMatch(/accept-encoding/i);
    expect(gz.rawPayload.length).toBeLessThan(plain.rawPayload.length / 2);
    expect(JSON.parse(gunzipSync(gz.rawPayload).toString())).toEqual(plain.json());
  });
  it('br: 1Y view is brotli-compressed, preferred over gzip', async () => {
    const a = await app();
    const plain = await a.inject(VIEW_1Y);
    const br = await a.inject({ url: VIEW_1Y, headers: { 'accept-encoding': 'gzip, br' } });
    expect(br.headers['content-encoding']).toBe('br');
    expect(JSON.parse(brotliDecompressSync(br.rawPayload).toString())).toEqual(plain.json());
  });
  it('no compression without Accept-Encoding or under 1 KB', async () => {
    const a = await app();
    expect((await a.inject(VIEW_1Y)).headers['content-encoding']).toBeUndefined();
    const health = await a.inject({ url: '/health', headers: { 'accept-encoding': 'gzip' } });
    expect(health.headers['content-encoding']).toBeUndefined();
    expect(health.json()).toEqual({ status: 'ok' });
  });
  it.each(ETAG_ROUTES)('ETag 304 on %s, Cache-Control unchanged', async (url, cacheControl) => {
    const a = await app();
    const first = await a.inject(url);
    expect(first.statusCode).toBe(200);
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^W\/".+"$/);
    expect(first.headers['cache-control']).toBe(cacheControl);

    const hit = await a.inject({ url, headers: { 'if-none-match': etag } });
    expect(hit.statusCode).toBe(304);
    expect(hit.rawPayload.length).toBe(0);
    expect(hit.headers.etag).toBe(etag);
    expect(hit.headers['cache-control']).toBe(cacheControl);
    expect(hit.headers['content-encoding']).toBeUndefined();

    // Same tag whatever the encoding: the hash is of the JSON, not the bytes on the wire.
    const gz = await a.inject({ url, headers: { 'accept-encoding': 'gzip' } });
    expect(gz.headers.etag).toBe(etag);
    expect(gz.headers['cache-control']).toBe(cacheControl);
    const gzHit = await a.inject({ url, headers: { 'accept-encoding': 'gzip', 'if-none-match': etag } });
    expect(gzHit.statusCode).toBe(304);
    expect(gzHit.rawPayload.length).toBe(0);
    expect(gzHit.headers['cache-control']).toBe(cacheControl);

    const miss = await a.inject({ url, headers: { 'if-none-match': 'W/"other"' } });
    expect(miss.statusCode).toBe(200);
    expect(miss.json()).toEqual(first.json());
  });
  it('/health keeps no-store and has no ETag', async () => {
    const res = await (await app()).inject({ url: '/health', headers: { 'accept-encoding': 'gzip' } });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers.etag).toBeUndefined();
  });
  it('errors keep { code, message } and get no ETag', async () => {
    const a = await app();
    for (const [url, status, code] of [
      ['/api/symbols/ZZZZ', 404, 'SYMBOL_NOT_FOUND'],
      ['/api/symbols/NVDA?range=5Y', 400, 'INVALID_RANGE'],
    ] as const) {
      const res = await a.inject({ url, headers: { 'accept-encoding': 'gzip' } });
      expect(res.statusCode).toBe(status);
      expect(res.headers.etag).toBeUndefined();
      expect(res.headers['content-encoding']).toBeUndefined();
      expectErrorBody(res.json(), code);
    }
    const star = await a.inject({ url: '/api/symbols/ZZZZ', headers: { 'if-none-match': '*' } });
    expect(star.statusCode).toBe(404);
    expectErrorBody(star.json(), 'SYMBOL_NOT_FOUND');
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

describe('error handling', () => {
  // Test-only route with a JSON schema, added before ready() (inject readies the app).
  async function schemaApp() {
    const a = await app();
    a.post('/test/schema', {
      schema: {
        body: { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } },
        querystring: { type: 'object', properties: { q: { type: 'integer' } } },
      },
    }, async () => ({ ok: true }));
    return a;
  }
  const post = (a: Awaited<ReturnType<typeof app>>, url: string, payload: unknown) =>
    a.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload) });

  it('schema validation on a body is 400 INVALID_BODY, on a query 400 INVALID_REQUEST', async () => {
    const a = await schemaApp();
    const body = await post(a, '/test/schema', {});
    expect(body.statusCode).toBe(400);
    expect(Object.keys(body.json()).sort()).toEqual(['code', 'message']);
    expect(body.json().code).toBe('INVALID_BODY');
    const query = await post(a, '/test/schema?q=abc', { n: 1 });
    expect(query.statusCode).toBe(400);
    expect(Object.keys(query.json()).sort()).toEqual(['code', 'message']);
    expect(query.json().code).toBe('INVALID_REQUEST');
    expect((await post(a, '/test/schema?q=1', { n: 1 })).statusCode).toBe(200);
  });
  it('GET /api/symbols/%E0%A4%A is 400 BAD_URL with { code, message }', async () => {
    const res = await (await app()).inject('/api/symbols/%E0%A4%A');
    expect(res.statusCode).toBe(400);
    expect(Object.keys(res.json()).sort()).toEqual(['code', 'message']);
    expect(res.json().code).toBe('BAD_URL');
  });
  it('malformed HTTP gets 400 BAD_REQUEST JSON', async () => {
    const a = await app();
    await a.listen({ port: 0, host: '127.0.0.1' });
    const { port } = a.server.address() as { port: number };
    const raw = await new Promise<string>((resolve, reject) => {
      let data = '';
      const socket = connect(port, '127.0.0.1', () => socket.write('GET / HTTP/1.1\r\nHost\r\n\r\n'));
      socket.on('data', (chunk) => (data += chunk));
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
    });
    await a.close();
    expect(raw.startsWith('HTTP/1.1 400 ')).toBe(true);
    const body = JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4));
    expect(body).toEqual({ code: 'BAD_REQUEST', message: expect.any(String) });
  });
  it('500 INTERNAL carries a uuid traceId and logs once at error with alert: true', async () => {
    const provider = fakeProvider();
    provider.fail = new TypeError('boom');
    const { lines, logStream } = logCapture();
    const res = await (await app({ provider, logStream })).inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(500);
    const { traceId } = res.json();
    expect(traceId).toMatch(UUID);
    const errors = atLevel(lines, ERROR);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ alert: true, traceId, msg: 'server error' });
  });
  it('502 ALPACA_UPSTREAM has x-intentional-failure: upstream and logs at warn, not error', async () => {
    const provider = fakeProvider('alpaca');
    provider.fail = new UpstreamError('alpaca down', 'alpaca');
    const { lines, logStream } = logCapture();
    const res = await (await app({ provider, logStream })).inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(502);
    expectErrorBody(res.json(), 'ALPACA_UPSTREAM');
    expect(res.headers['x-intentional-failure']).toBe('upstream');
    expect(atLevel(lines, ERROR)).toHaveLength(0);
    expect(atLevel(lines, WARN)).toEqual([expect.objectContaining({ code: 'ALPACA_UPSTREAM', intentionalFailure: 'upstream' })]);
  });
  it('a 404 or 429 has no x-intentional-failure header and no error log', async () => {
    const { lines, logStream } = logCapture();
    const a = await app({ config: { ...config, RATE_LIMIT_SYMBOLS_PER_MINUTE: 1 }, logStream });
    const missing = await a.inject('/api/symbols/ZZZZ');
    const limited = await a.inject('/api/symbols/NVDA');
    expect([missing.statusCode, limited.statusCode]).toEqual([404, 429]);
    expect(missing.headers['x-intentional-failure']).toBeUndefined();
    expect(limited.headers['x-intentional-failure']).toBeUndefined();
    expect(atLevel(lines, ERROR)).toHaveLength(0);
    expect(atLevel(lines, WARN)).toHaveLength(0);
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
    c.t += (SNAPSHOT_TTL + SNAPSHOT_GRACE) * 1000; // past the snapshot's grace window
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
    c.t += (SNAPSHOT_TTL + SNAPSHOT_GRACE) * 1000; // past the snapshot's grace window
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
  it('chat says it couldn\'t load the symbol when the provider fails with keys configured', async () => {
    const provider = fakeProvider('alpaca');
    provider.fail = new UpstreamError('alpaca down', 'alpaca');
    const a = await app({ provider });
    const res = await a.inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload: { message: 'how is NVDA doing?' } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.text).toBe("I couldn't load NVDA right now.");
    expect(body.view).toBeUndefined();
    expect(body.quote).toBeUndefined();
    const saved = Conversation.parse((await a.inject(`/api/conversations/${body.conversationId}`)).json());
    expect(saved.messages[1]).toMatchObject({ role: 'agent', text: "I couldn't load NVDA right now." });
    expect(saved.messages[1].view).toBeUndefined();
    expect(saved.messages[1].quote).toBeUndefined();
  });
  it('chat keeps the fixture view in fixture mode when the provider fails', async () => {
    const provider = fakeProvider();
    provider.fail = new UpstreamError('fixture down');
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
  it('rate limit is per visitor behind a proxy, and spoofed headers do not open a fresh bucket', async () => {
    const limited = (trustProxy: 'off' | 'cloudflare' | 'nginx') =>
      app({ config: { ...config, RATE_LIMIT_SYMBOLS_PER_MINUTE: 3, TRUST_PROXY: trustProxy } });
    const visitor = (a: Awaited<ReturnType<typeof app>>, peer: string, headers: Record<string, string>) =>
      a.inject({ url: '/api/symbols/NVDA', remoteAddress: peer, headers });

    // cloudflare: per CF-Connecting-IP; a spoofed X-Forwarded-For / X-Real-IP is ignored.
    const cf = await limited('cloudflare');
    for (const spoof of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
      expect((await visitor(cf, '127.0.0.1', { 'cf-connecting-ip': '5.5.5.5', 'x-forwarded-for': spoof, 'x-real-ip': spoof })).statusCode).toBe(200);
    }
    expect((await visitor(cf, '127.0.0.1', { 'cf-connecting-ip': '5.5.5.5', 'x-forwarded-for': '4.4.4.4' })).statusCode).toBe(429);
    expect((await visitor(cf, '127.0.0.1', { 'cf-connecting-ip': '6.6.6.6' })).statusCode).toBe(200);

    // nginx: per X-Real-IP / last X-Forwarded-For; changing the first entry or CF-Connecting-IP does not help.
    const nginx = await limited('nginx');
    for (const spoof of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
      expect((await visitor(nginx, '172.18.0.2', { 'x-forwarded-for': `${spoof}, 5.5.5.5`, 'cf-connecting-ip': spoof })).statusCode).toBe(200);
    }
    expect((await visitor(nginx, '172.18.0.2', { 'x-forwarded-for': '4.4.4.4, 5.5.5.5' })).statusCode).toBe(429);
    expect((await visitor(nginx, '172.18.0.2', { 'x-real-ip': '5.5.5.5' })).statusCode).toBe(429);
    expect((await visitor(nginx, '172.18.0.2', { 'x-real-ip': '6.6.6.6' })).statusCode).toBe(200);

    // off: one bucket per socket address, whatever the headers say.
    const off = await limited('off');
    for (const ip of ['5.5.5.5', '6.6.6.6', '7.7.7.7']) {
      expect((await visitor(off, '127.0.0.1', { 'cf-connecting-ip': ip, 'x-real-ip': ip, 'x-forwarded-for': ip })).statusCode).toBe(200);
    }
    expect((await visitor(off, '127.0.0.1', { 'cf-connecting-ip': '8.8.8.8' })).statusCode).toBe(429);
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
    // A cold NVDA view costs 2 calls: snapshot, one year of daily bars (stored in SQLite).
    const budget = createRateBudget({ perMinute: 2, now: () => c.t });
    const provider = createRouterProvider(createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch: fake.fetch, now, budget }));
    const a = await app({ provider, store, now });
    const warm = await a.inject('/api/symbols/NVDA');
    expect(warm.statusCode).toBe(200);
    expect(warm.json().stale).toBe(false);
    expect(budget.used()).toBe(2);

    c.t += (SNAPSHOT_TTL + SNAPSHOT_GRACE) * 1000; // past the snapshot's grace window
    const res = await a.inject('/api/symbols/NVDA');
    expect(res.statusCode).toBe(200);
    expect(SymbolView.parse(res.json()).stale).toBe(true);
    expect(fake.requests).toHaveLength(2);

    const cold = await a.inject('/api/symbols/AAPL');
    expect(cold.statusCode).toBe(502);
    expectErrorBody(cold.json(), 'ALPACA_UPSTREAM');
    expect(fake.requests).toHaveLength(2);
  });
});

describe('history', () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tempDbPath = () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-history-'));
    tmpDirs.push(dir);
    return join(dir, 'api.sqlite');
  };

  // An API start: Alpaca on synthetic NVDA daily bars (a new fake each time), a fresh cache, its own clock.
  // `failBars` answers the bars endpoint with HTTP 500 (retried, then UpstreamError).
  async function start(iso: string, deps: { db?: DatabaseSync; databasePath?: string; failBars?: boolean } = {}) {
    const c = { t: Date.parse(iso) };
    const now = () => new Date(c.t);
    const fake = fakeAlpaca({ synthDaily: true });
    const bars: { url: URL }[] = [];
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname !== '/v2/stocks/bars') return fake.fetch(input, init);
      bars.push({ url });
      return deps.failBars ? json({ message: 'down' }, 500) : fake.fetch(input, init);
    };
    const provider = createRouterProvider(createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now }));
    const a = await app({
      provider,
      store: new MemoryCacheStore(() => c.t),
      now,
      db: deps.db,
      config: { ...config, DATABASE_PATH: deps.databasePath ?? ':memory:' },
    });
    return { a, c, barsRequests: () => bars };
  }
  const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  it('history: a fresh API start serves 1M/3M/YTD/1Y from SQLite with zero Alpaca bars calls', async () => {
    const databasePath = tempDbPath();
    const first = await start('2026-12-01T15:00:00Z', { databasePath });
    const warm = await first.a.inject('/api/symbols/NVDA?range=1Y');
    expect(warm.statusCode).toBe(200);
    expect(first.barsRequests()).toHaveLength(1);
    await first.a.close();

    const second = await start('2026-12-01T15:00:00Z', { databasePath });
    const views: Record<string, Candle[]> = {};
    for (const range of ['1M', '3M', 'YTD', '1Y']) {
      const view = await second.a.inject(`/api/symbols/NVDA?range=${range}`);
      const bars = await second.a.inject(`/api/symbols/NVDA/bars?range=${range}`);
      expect([view.statusCode, bars.statusCode]).toEqual([200, 200]);
      expect(SymbolView.parse(view.json()).bars).toEqual(bars.json());
      views[range] = bars.json();
    }
    await second.a.close();
    expect(second.barsRequests()).toHaveLength(0);
    expect(views['1Y']).toEqual(SymbolView.parse(warm.json()).bars);
    expect(views['1M'].length).toBeGreaterThan(15);
  });

  it('history: a gap fetches only the missing days', async () => {
    const db = openDatabase(':memory:');
    const before = await start('2026-11-21T15:00:00Z', { db }); // Sat: span through Fri 11-20
    await before.a.inject('/api/symbols/NVDA?range=1Y');
    await before.a.close();
    expect(db.prepare("SELECT last_date FROM daily_bar_spans WHERE symbol = 'NVDA'").get()).toEqual({ last_date: '2026-11-20' });

    const after = await start('2026-12-01T15:00:00Z', { db });
    expect((await after.a.inject('/api/symbols/NVDA?range=1Y')).statusCode).toBe(200);
    expect(after.barsRequests().map((r) => [r.url.searchParams.get('start'), r.url.searchParams.get('end')])).toEqual([
      ['2026-11-21', '2026-11-30'],
    ]);
    const added = db.prepare("SELECT date FROM daily_bars WHERE symbol = 'NVDA' AND date > '2026-11-20' ORDER BY date").all();
    expect(added.map((r) => r.date)).toEqual(['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30']);
    await after.a.inject('/api/symbols/NVDA?range=1Y');
    await after.a.inject('/api/symbols/NVDA/bars?range=1M');
    expect(after.barsRequests()).toHaveLength(1);
  });

  it('history: a failed gap fill serves SQLite as stale; with nothing stored it is 502', async () => {
    const db = openDatabase(':memory:');
    await (await start('2026-11-21T15:00:00Z', { db })).a.inject('/api/symbols/NVDA?range=1M');
    const failing = await start('2026-12-01T15:00:00Z', { db, failBars: true });
    const res = await failing.a.inject('/api/symbols/NVDA?range=1M');
    expect(res.statusCode).toBe(200);
    expect(SymbolView.parse(res.json()).stale).toBe(true);
    expect(failing.barsRequests()).toHaveLength(3); // one fill, retried twice

    const empty = await start('2026-12-01T15:00:00Z', { failBars: true });
    const cold = await empty.a.inject('/api/symbols/NVDA?range=1M');
    expect(cold.statusCode).toBe(502);
    expectErrorBody(cold.json(), 'ALPACA_UPSTREAM');
  });

  it('history: an unknown symbol is 404 and writes nothing', async () => {
    const db = openDatabase(':memory:');
    const { a, barsRequests } = await start('2026-12-01T15:00:00Z', { db });
    expect((await a.inject('/api/symbols/ZZZZ?range=YTD')).statusCode).toBe(404);
    expect((await a.inject('/api/symbols/ZZZZ/bars?range=3M')).statusCode).toBe(404);
    expect(barsRequests()).toHaveLength(0);
    expect([count(db, 'daily_bars'), count(db, 'daily_bar_spans')]).toEqual([0, 0]);
  });

  it('history: fixture symbols answer 3M and YTD from memory', async () => {
    const a = await app();
    for (const url of ['/api/symbols/BTC?range=YTD', '/api/symbols/BTC?range=3M', '/api/symbols/NVDA/bars?range=YTD']) {
      expect((await a.inject(url)).statusCode).toBe(200);
    }
    const res = await a.inject('/api/symbols/BTC/bars?range=3M');
    expect(Candle.array().parse(res.json())).toHaveLength(92);
    expect(res.headers['cache-control']).toBe('public, s-maxage=300, stale-while-revalidate=3600');
  });
});
