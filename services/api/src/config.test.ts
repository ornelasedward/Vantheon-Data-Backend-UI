import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';
import { buildApp } from './server';

// Next's types make NODE_ENV required on ProcessEnv.
const env = (vars: Record<string, string> = {}) => ({ NODE_ENV: 'test' as const, ...vars });

describe('loadConfig', () => {
  it('treats empty Alpaca keys as missing', () => {
    const config = loadConfig(env({ ALPACA_API_KEY_ID: '', ALPACA_API_SECRET_KEY: '' }));
    expect(config.ALPACA_API_KEY_ID).toBeUndefined();
    expect(config.ALPACA_API_SECRET_KEY).toBeUndefined();
  });
  it('keeps keys that are set', () => {
    expect(loadConfig(env({ ALPACA_API_KEY_ID: 'id', ALPACA_API_SECRET_KEY: 'secret' })).ALPACA_API_KEY_ID).toBe('id');
  });
  it('defaults DATABASE_PATH to the gitignored data folder', () => {
    expect(loadConfig(env()).DATABASE_PATH).toBe('services/api/data/market-chat.db');
    expect(loadConfig(env({ DATABASE_PATH: ':memory:' })).DATABASE_PATH).toBe(':memory:');
  });
  it('defaults the rate limit and cache caps, and takes overrides', () => {
    const config = loadConfig(env());
    expect(config.RATE_LIMIT_SYMBOLS_PER_MINUTE).toBe(120);
    expect(config.CACHE_MAX_ENTRIES).toBe(2000);
    expect(config.LAST_GOOD_MAX_ENTRIES).toBe(2000);
    const custom = loadConfig(env({ RATE_LIMIT_SYMBOLS_PER_MINUTE: '30', CACHE_MAX_ENTRIES: '50', LAST_GOOD_MAX_ENTRIES: '60' }));
    expect([custom.RATE_LIMIT_SYMBOLS_PER_MINUTE, custom.CACHE_MAX_ENTRIES, custom.LAST_GOOD_MAX_ENTRIES]).toEqual([30, 50, 60]);
  });
  it('defaults TRUST_PROXY to off, treats empty as off, and takes off/cloudflare/nginx', () => {
    expect(loadConfig(env()).TRUST_PROXY).toBe('off');
    expect(loadConfig(env({ TRUST_PROXY: '' })).TRUST_PROXY).toBe('off');
    for (const mode of ['off', 'cloudflare', 'nginx']) expect(loadConfig(env({ TRUST_PROXY: mode })).TRUST_PROXY).toBe(mode);
  });
  it('fails fast on an unknown TRUST_PROXY with a clear message', () => {
    for (const value of ['true', 'maybe', 'Cloudflare']) {
      expect(() => loadConfig(env({ TRUST_PROXY: value }))).toThrow('TRUST_PROXY must be off, cloudflare or nginx');
    }
  });
  it('starts with .env.example copied as is: every empty value counts as unset', () => {
    const example = parseEnv(readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8')) as Record<string, string>;
    expect(loadConfig(env(example))).toEqual({
      API_PORT: 4000,
      CORS_ORIGIN: 'http://localhost:3000',
      DATABASE_PATH: 'services/api/data/market-chat.db',
      RATE_LIMIT_SYMBOLS_PER_MINUTE: 120,
      TRUST_PROXY: 'off',
      CACHE_MAX_ENTRIES: 2000,
      LAST_GOOD_MAX_ENTRIES: 2000,
      ALPACA_TRADING_URL: 'https://paper-api.alpaca.markets',
      ALPACA_STREAM_URL: 'wss://stream.data.alpaca.markets/v2/iex',
      ALPACA_STREAM_MAX_SYMBOLS: 30,
    });
  });
  it('defaults the Alpaca stream to the IEX feed with a 30-symbol cap, and takes overrides', () => {
    const config = loadConfig(env());
    expect(config.ALPACA_STREAM_URL).toBe('wss://stream.data.alpaca.markets/v2/iex');
    expect(config.ALPACA_STREAM_MAX_SYMBOLS).toBe(30);
    const custom = loadConfig(env({ ALPACA_STREAM_URL: 'wss://stream.data.alpaca.markets/v2/test', ALPACA_STREAM_MAX_SYMBOLS: '5' }));
    expect([custom.ALPACA_STREAM_URL, custom.ALPACA_STREAM_MAX_SYMBOLS]).toEqual(['wss://stream.data.alpaca.markets/v2/test', 5]);
    expect(() => loadConfig(env({ ALPACA_STREAM_URL: 'not a url' }))).toThrow();
    expect(() => loadConfig(env({ ALPACA_STREAM_MAX_SYMBOLS: '0' }))).toThrow();
  });
  for (const name of ['RATE_LIMIT_SYMBOLS_PER_MINUTE', 'CACHE_MAX_ENTRIES', 'LAST_GOOD_MAX_ENTRIES']) {
    it(`fails fast on ${name}=0 or abc`, () => {
      expect(() => loadConfig(env({ [name]: '0' }))).toThrow();
      expect(() => loadConfig(env({ [name]: 'abc' }))).toThrow();
    });
  }
});

describe('provider selection', () => {
  for (const [label, vars] of [
    ['missing', {}],
    ['empty', { ALPACA_API_KEY_ID: '', ALPACA_API_SECRET_KEY: '' }],
    ['half set', { ALPACA_API_KEY_ID: 'id' }],
  ] as const) {
    it(`serves fixtures when the keys are ${label}`, async () => {
      const app = await buildApp({ config: loadConfig(env({ DATABASE_PATH: ':memory:', ...vars })) });
      const res = await app.inject('/api/symbols/NVDA');
      expect(res.statusCode).toBe(200);
      expect(res.json().quote.source).toBe('fixture');
    });
  }
  it('chat replies carry the same source as the symbols route', async () => {
    const app = await buildApp({ config: loadConfig(env({ DATABASE_PATH: ':memory:' })) });
    const view = (await app.inject('/api/symbols/NVDA')).json();
    const chat = (
      await app.inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload: { message: 'how is NVDA doing?' } })
    ).json();
    expect(chat.view.quote.source).toBe(view.quote.source);
  });
});
