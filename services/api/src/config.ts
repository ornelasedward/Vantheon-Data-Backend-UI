import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Env is parsed once at startup; a bad value fails fast.
export const Config = z.object({
  API_PORT: z.coerce.number().int().default(4000),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),
  // Alpaca market data keys; without both the API serves fixtures.
  ALPACA_API_KEY_ID: z.string().optional(),
  ALPACA_API_SECRET_KEY: z.string().optional(),
  // Alpaca Trading API host, read only for the tradable US equity list (GET /v2/assets) with the same keys.
  ALPACA_TRADING_URL: z.url().default('https://paper-api.alpaca.markets'),
  // Alpaca market-data stream (one socket per process). The test feed (path /v2/test, symbol FAKEPACA)
  // runs at any hour: the market-hours gate is off for it and its source is alpaca-test.
  ALPACA_STREAM_URL: z.url().default('wss://stream.data.alpaca.markets/v2/iex'),
  // Symbols streamed at once (Alpaca free plan: 30); watchers past it fall back to polling.
  ALPACA_STREAM_MAX_SYMBOLS: z.coerce.number().int().positive().default(30),
  // SQLite file; ':memory:' in tests. Relative paths resolve from the repo root.
  DATABASE_PATH: z.string().default('services/api/data/market-chat.db'),
  // Requests per client IP per minute across /api/symbols/* (one named policy, see rate-limit.ts).
  RATE_LIMIT_SYMBOLS_PER_MINUTE: z.coerce.number().int().positive().default(120),
  // Where the rate-limit key comes from (see client-ip.ts): off = the socket address, cloudflare =
  // CF-Connecting-IP, nginx = X-Real-IP or the last X-Forwarded-For entry.
  TRUST_PROXY: z.enum(['off', 'cloudflare', 'nginx'], { error: 'TRUST_PROXY must be off, cloudflare or nginx' }).default('off'),
  // Size caps for the in-memory cache and its last-good map (least recently used evicted).
  CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(2000),
  LAST_GOOD_MAX_ENTRIES: z.coerce.number().int().positive().default(2000),
});
export type Config = z.infer<typeof Config>;

const ENV_FILE = fileURLToPath(new URL('../../../.env.local', import.meta.url));

// Only the API process reads .env.local; vars already set in the shell win.
// An empty value (`API_PORT=`, as in .env.example) counts as unset, so its default applies.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env && existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  return Config.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
}
