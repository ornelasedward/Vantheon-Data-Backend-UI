import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../server';
import { openDatabase } from './client';
import { checkSchema, migrate } from './migrate';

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
const FILES = ['20261201_create_conversations_and_messages.sql', '20261202_create_daily_bars.sql', '20261203_create_watchlists.sql'];
const TABLES = ['conversations', 'messages', 'daily_bars', 'daily_bar_spans', 'watchlists', 'watchlist_items', 'schema_migrations'];
const sqlOf = (file: string) => readFileSync(fileURLToPath(new URL(`../../migrations/${file}`, import.meta.url)), 'utf8');

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('migrate', () => {
  it('applies every migration twice without error', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db)).toEqual({ applied: FILES, total: 3 });
    expect(migrate(db)).toEqual({ applied: [], total: 3 });
    expect(db.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map((r) => r.name)).toEqual(FILES);

    // Each file itself is idempotent, not only the runner.
    const raw = openDatabase(':memory:');
    for (const file of FILES) {
      raw.exec(sqlOf(file));
      raw.exec(sqlOf(file));
    }
    checkSchema(raw, ['conversations', 'messages', 'daily_bars', 'daily_bar_spans', 'watchlists', 'watchlist_items']);
    // The seed inserts its rows once, however often the file runs.
    for (const conn of [db, raw]) {
      expect(conn.prepare('SELECT COUNT(*) AS n FROM watchlists').get()).toEqual({ n: 1 });
      expect(conn.prepare('SELECT symbol FROM watchlist_items ORDER BY position').all().map((r) => r.symbol)).toEqual([
        'NVDA',
        'AAPL',
        'TSLA',
        'MSFT',
        'AMZN',
      ]);
    }
  });

  it('startup check fails clearly when a table is missing', async () => {
    const db = openDatabase(':memory:');
    migrate(db);
    checkSchema(db, TABLES);
    db.exec('DROP TABLE messages');
    expect(() => checkSchema(db, TABLES)).toThrow('database: missing table(s) messages');
    await expect(buildApp({ config, db })).rejects.toThrow(/messages/);
  });

  it('startup check names daily_bars when it is missing', () => {
    // A database with only the first migration applied, as before this one existed.
    const db = openDatabase(':memory:');
    db.exec(sqlOf(FILES[0]));
    expect(() => checkSchema(db, TABLES)).toThrow('database: missing table(s) daily_bars, daily_bar_spans, watchlists, watchlist_items, schema_migrations');
    expect(() => checkSchema(db, ['conversations', 'messages', 'daily_bars'])).toThrow('database: missing table(s) daily_bars');
  });

  it('a failing migration rolls back and stops', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-migrations-'));
    tmpDirs.push(dir);
    writeFileSync(join(dir, '20261201_ok.sql'), '-- Idempotent.\nCREATE TABLE IF NOT EXISTS a (id TEXT PRIMARY KEY);');
    writeFileSync(join(dir, '20261202_bad.sql'), '-- Idempotent.\nCREATE TABLE IF NOT EXISTS b (id TEXT PRIMARY KEY);\nNOT SQL;');
    writeFileSync(join(dir, '20261203_later.sql'), '-- Idempotent.\nCREATE TABLE IF NOT EXISTS c (id TEXT PRIMARY KEY);');
    const db = openDatabase(':memory:');
    expect(() => migrate(db, dir)).toThrow('20261202_bad.sql');
    expect(db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name)).toEqual(['20261201_ok.sql']);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('a', 'b', 'c')").all().map((r) => r.name);
    expect(tables).toEqual(['a']);
  });
});
