import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// An empty value (`ALPACA_API_KEY_ID=`) counts as missing.
const optionalSecret = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());

// Env is parsed once at startup; a bad value fails fast.
export const Config = z.object({
  API_PORT: z.coerce.number().int().default(4000),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),
  // Alpaca market data keys; without both the API serves fixtures.
  ALPACA_API_KEY_ID: optionalSecret,
  ALPACA_API_SECRET_KEY: optionalSecret,
  // SQLite file; ':memory:' in tests. Relative paths resolve from the repo root.
  DATABASE_PATH: z.string().default('services/api/data/market-chat.db'),
  // Requests per client IP per minute across /api/symbols/* (one named policy, see rate-limit.ts).
  RATE_LIMIT_SYMBOLS_PER_MINUTE: z.coerce.number().int().positive().default(120),
  // Where the rate-limit key comes from (see client-ip.ts): off = the socket address, cloudflare =
  // CF-Connecting-IP, nginx = X-Real-IP or the last X-Forwarded-For entry. Empty counts as unset.
  TRUST_PROXY: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['off', 'cloudflare', 'nginx'], { error: 'TRUST_PROXY must be off, cloudflare or nginx' }).default('off'),
  ),
  // Size caps for the in-memory cache and its last-good map (least recently used evicted).
  CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(2000),
  LAST_GOOD_MAX_ENTRIES: z.coerce.number().int().positive().default(2000),
});
export type Config = z.infer<typeof Config>;

const ENV_FILE = fileURLToPath(new URL('../../../.env.local', import.meta.url));

// Only the API process reads .env.local; vars already set in the shell win.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env && existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  return Config.parse(env);
}
