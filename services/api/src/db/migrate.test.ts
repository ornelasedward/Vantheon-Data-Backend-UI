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
  ALPACA_STREAM_URL: 'wss://stream.data.alpaca.markets/v2/iex',
  ALPACA_STREAM_MAX_SYMBOLS: 30,
};
const FIRST = '20261201_create_conversations_and_messages.sql';
const TABLES = ['conversations', 'messages', 'schema_migrations'];

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('migrate', () => {
  it('applies every migration twice without error', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db)).toEqual({ applied: [FIRST], total: 1 });
    expect(migrate(db)).toEqual({ applied: [], total: 1 });
    expect(db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name)).toEqual([FIRST]);

    // The file itself is idempotent, not only the runner.
    const sql = readFileSync(fileURLToPath(new URL(`../../migrations/${FIRST}`, import.meta.url)), 'utf8');
    const raw = openDatabase(':memory:');
    raw.exec(sql);
    raw.exec(sql);
    checkSchema(raw, ['conversations', 'messages']);
  });

  it('startup check fails clearly when a table is missing', async () => {
    const db = openDatabase(':memory:');
    migrate(db);
    checkSchema(db, TABLES);
    db.exec('DROP TABLE messages');
    expect(() => checkSchema(db, TABLES)).toThrow('database: missing table(s) messages');
    await expect(buildApp({ config, db })).rejects.toThrow(/messages/);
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
