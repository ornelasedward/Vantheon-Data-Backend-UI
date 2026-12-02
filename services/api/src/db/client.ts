import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

// Absolute path of the database file; ':memory:' stays as is.
export function resolveDatabasePath(path: string): string {
  return path === ':memory:' ? path : resolve(REPO_ROOT, path);
}

// Opens the SQLite file (creating its folder), with WAL and foreign keys on.
export function openDatabase(path: string): DatabaseSync {
  const file = resolveDatabasePath(path);
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  return db;
}

// Timestamps the services write, in the same ISO-8601 UTC form as the column defaults.
// The one place SQLite and Postgres time differ (Postgres: timestamptz / now()).
export function nowIso(now: () => Date): string {
  return now().toISOString();
}
