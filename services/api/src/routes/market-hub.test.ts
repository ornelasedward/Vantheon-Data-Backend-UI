import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { HubEnvelope } from '@/lib/live/envelope';
import { fakeAlpaca } from '../providers/__fixtures__/alpaca/fake';
import { fakeAlpacaStream, waitFor, type FakeAlpacaStream } from '../providers/__fixtures__/alpaca/fake-stream';
import { createAlpacaProvider } from '../providers/alpaca';
import { createAlpacaStream } from '../providers/alpaca-stream';
import { createRouterProvider } from '../providers/router';
import { buildApp } from '../server';

const ORIGIN = 'http://localhost:3000';

let fake: FakeAlpacaStream | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const clients: WebSocket[] = [];

afterEach(async () => {
  clients.splice(0).forEach((c) => c.terminate());
  await app?.close();
  app = undefined;
  await fake?.close();
  fake = undefined;
});

// The API on a real port, its stream pointed at the fake Alpaca server on the test path (no market-hours
// gate), REST on the recorded Alpaca JSON (NVDA).
async function start() {
  const f = (fake = await fakeAlpacaStream({ path: '/v2/test' }));
  app = await buildApp({
    config: {
      API_PORT: 0,
      CORS_ORIGIN: ORIGIN,
      DATABASE_PATH: ':memory:',
      RATE_LIMIT_SYMBOLS_PER_MINUTE: 120,
      TRUST_PROXY: 'off',
      CACHE_MAX_ENTRIES: 2000,
      LAST_GOOD_MAX_ENTRIES: 2000,
      ALPACA_TRADING_URL: 'https://paper-api.alpaca.markets',
      ALPACA_STREAM_URL: f.url,
      ALPACA_STREAM_MAX_SYMBOLS: 30,
    },
    provider: createRouterProvider(createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch: fakeAlpaca().fetch })),
    stream: createAlpacaStream({ url: f.url, keyId: 'k', secretKey: 's', random: () => 0 }),
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { fake: f, url: `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/hubs/market` };
}

// A browser-like client; every frame must parse as a HubEnvelope.
async function client(url: string, origin = ORIGIN) {
  const ws = new WebSocket(url, { origin });
  clients.push(ws);
  const got: HubEnvelope[] = [];
  const closed: { code?: number } = {};
  ws.on('message', (data) => got.push(HubEnvelope.parse(JSON.parse(String(data)))));
  ws.on('close', (code) => (closed.code = code));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const quotes = () => got.filter((e) => e.kind === 'quote');
  return {
    ws,
    got,
    closed,
    quotes,
    send: (msg: unknown) => ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)),
  };
}

describe('/hubs/market', () => {
  it('fans out to two clients; after one unsubscribes the other keeps receiving', async () => {
    const { fake, url } = await start();
    const a = await client(url);
    const b = await client(url);
    a.send({ action: 'subscribe', symbol: 'fakepaca' });
    b.send({ action: 'subscribe', symbol: 'FAKEPACA' });
    await waitFor(() => fake.subs.trades.has('FAKEPACA'));
    await waitFor(() => [a, b].every((c) => c.got.some((e) => e.kind === 'status' && e.status === 'live')));
    expect(fake.messages.filter((m) => m.action === 'subscribe')).toHaveLength(1);

    fake.trade('FAKEPACA', 101.5, '2026-12-01T15:00:00Z');
    await waitFor(() => a.quotes().length === 1 && b.quotes().length === 1);
    expect(a.quotes()[0]).toEqual({ kind: 'quote', symbol: 'FAKEPACA', price: 101.5, changePct24h: null, asOf: '2026-12-01T15:00:00.000Z', source: 'alpaca-test' });

    a.send({ action: 'unsubscribe', symbol: 'FAKEPACA' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    fake.trade('FAKEPACA', 102, '2026-12-01T15:00:01Z');
    await waitFor(() => b.quotes().length === 2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(a.quotes()).toHaveLength(1);
    expect(b.quotes()[1].price).toBe(102);
    expect(fake.messages.filter((m) => m.action === 'unsubscribe')).toHaveLength(0);
  });

  it('a disconnecting client unwatches its symbols', async () => {
    const { fake, url } = await start();
    const a = await client(url);
    a.send({ action: 'subscribe', symbol: 'FAKEPACA' });
    await waitFor(() => fake.subs.trades.has('FAKEPACA'));
    a.ws.close();
    await waitFor(() => !fake.subs.trades.has('FAKEPACA'));
    expect(fake.messages.at(-1)).toEqual({ action: 'unsubscribe', trades: ['FAKEPACA'], bars: ['FAKEPACA'] });
  });

  it('answers bad messages with { kind: error, code: INVALID_MESSAGE }', async () => {
    const { url } = await start();
    const a = await client(url);
    a.send('not json');
    a.send({ action: 'subscribe', symbol: '$$$' });
    a.send({ action: 'buy', symbol: 'NVDA' });
    await waitFor(() => a.got.length === 3);
    expect(a.got.map((e) => e.kind === 'error' && e.code)).toEqual(['INVALID_MESSAGE', 'INVALID_MESSAGE', 'INVALID_MESSAGE']);
  });

  it('refuses the 11th symbol on one connection with TOO_MANY_SYMBOLS', async () => {
    const { fake, url } = await start();
    const a = await client(url);
    for (let i = 0; i < 11; i++) a.send({ action: 'subscribe', symbol: `S${i}` });
    await waitFor(() => a.got.some((e) => e.kind === 'error'));
    expect(a.got.filter((e) => e.kind === 'error')).toEqual([
      { kind: 'error', code: 'TOO_MANY_SYMBOLS', message: 'at most 10 symbols per connection' },
    ]);
    await waitFor(() => fake.subs.trades.size === 10);
    expect(fake.subs.trades.has('S10')).toBe(false);
  });

  it('closes a connection from another Origin with 1008', async () => {
    const { url } = await start();
    const a = await client(url, 'http://evil.example');
    await waitFor(() => a.closed.code !== undefined);
    expect(a.closed.code).toBe(1008);
  });

  it('closes a client that sends more than 1 KB', async () => {
    const { url } = await start();
    const a = await client(url);
    a.send({ action: 'subscribe', symbol: 'x'.repeat(2000) });
    await waitFor(() => a.closed.code !== undefined);
    expect(a.closed.code).toBe(1009);
  });

  it('writes trades through: REST returns the pushed price and asOf', async () => {
    const { fake, url } = await start();
    const a = await client(url);
    a.send({ action: 'subscribe', symbol: 'NVDA' });
    // The first quote comes from the REST snapshot (recorded: 156.75, prev close 152.39).
    await waitFor(() => fake.subs.trades.has('NVDA') && a.quotes().length === 1);
    expect(a.quotes()[0].price).toBe(156.75);
    fake.trade('NVDA', 190, new Date().toISOString());
    await waitFor(() => a.quotes().length === 2);
    const pushed = a.quotes()[1];
    expect(pushed.changePct24h).toBeCloseTo((190 / 152.39 - 1) * 100, 6);
    const view = (await app!.inject('/api/symbols/NVDA?range=1D')).json();
    expect(view.quote.price).toBe(190);
    expect(view.quote.asOf).toBe(pushed.asOf);
    expect(view.quote.changePct24h).toBeCloseTo(pushed.changePct24h!, 6);
  });
});
