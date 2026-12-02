import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

// Runs each *.sql file in name order, once: inside its own transaction, recorded in schema_migrations.
// A failed file rolls back and stops (the API does not start). Local development only; deployed
// environments hand-run the same files.
export function migrate(db: DatabaseSync, dir = MIGRATIONS_DIR): { applied: string[]; total: number } {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const done = new Set(db.prepare('SELECT name FROM schema_migrations').all().map((row) => row.name as string));
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(join(dir, file), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    applied.push(file);
  }
  return { applied, total: files.length };
}

// Refuses to start when a table the code needs is missing (TraderX's to_regclass guard).
export function checkSchema(db: DatabaseSync, tables: string[]): void {
  const found = new Set(
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${tables.map(() => '?').join(', ')})`)
      .all(...tables)
      .map((row) => row.name as string),
  );
  const missing = tables.filter((t) => !found.has(t));
  if (missing.length) throw new Error(`database: missing table(s) ${missing.join(', ')}`);
}
