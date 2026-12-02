import type { DatabaseSync } from 'node:sqlite';
import type { Candle } from '@/lib/candles';
import { nowIso } from '../db/client';
import { UpstreamError } from '../errors';
import { addDays, hasWeekday, nyDate } from '../market-hours';
import type { DailyHistory } from '../providers/fixture';

export type DailyBarsService = ReturnType<typeof createDailyBarsService>;

type Span = { first_date: string; last_date: string };

// Closed daily bars in SQLite: history survives restarts and only the days the span lacks are fetched.
// Shared market data, final once its session ends: no TTL, kept until a span is purged (README).
// Today's forming bar never comes through here. No repository layer; SQL with ? parameters only.
// Gap fill after TraderX alerts' CachingCandleProvider/SeriesShard: classify, one fill per symbol at a
// time, re-classify after the wait, and a known-through watermark (daily_bar_spans) so empty days are
// never re-probed.
export function createDailyBarsService(db: DatabaseSync, history: DailyHistory, now: () => Date) {
  const locks = new Map<string, Promise<void>>();

  const spanOf = (symbol: string) =>
    db.prepare('SELECT first_date, last_date FROM daily_bar_spans WHERE symbol = ?').get(symbol) as Span | undefined;

  function select(symbol: string, from: string, to: string): Candle[] {
    return db
      .prepare('SELECT t, o, h, l, c, v FROM daily_bars WHERE symbol = ? AND date >= ? AND date <= ? ORDER BY date')
      .all(symbol, from, to)
      .map((r) => ({ t: r.t as number, o: r.o as number, h: r.h as number, l: r.l as number, c: r.c as number, v: r.v as number }));
  }

  // The [from, to] pieces the span lacks, skipping a piece with no weekday in it (nothing to fetch).
  function gaps(symbol: string, from: string, to: string): [string, string][] {
    const span = spanOf(symbol);
    const pieces: [string, string][] = span
      ? [
          [from, addDays(span.first_date, -1)],
          [addDays(span.last_date, 1), to],
        ]
      : [[from, to]];
    return pieces.filter(([a, b]) => a <= b && hasWeekday(a, b));
  }

  // One fill per symbol at a time; a waiter re-classifies once the fill before it is done.
  async function exclusive<T>(symbol: string, fn: () => Promise<T>): Promise<T> {
    const before = locks.get(symbol) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((resolve) => (release = resolve));
    const mine = before.then(() => done);
    locks.set(symbol, mine);
    await before;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(symbol) === mine) locks.delete(symbol);
    }
  }

  // Upserts the fetched bars and widens the span over [from, to] in one transaction.
  function save(symbol: string, from: string, to: string, bars: Candle[]): void {
    const at = nowIso(now);
    const span = spanOf(symbol);
    const insert = db.prepare(
      `INSERT INTO daily_bars (symbol, date, t, o, h, l, c, v, source, adjustment, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (symbol, date) DO UPDATE SET
         t = excluded.t, o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c, v = excluded.v,
         source = excluded.source, adjustment = excluded.adjustment, updated_at = excluded.updated_at`,
    );
    db.exec('BEGIN');
    try {
      for (const b of bars) {
        insert.run(symbol, nyDate(b.t), b.t, b.o, b.h, b.l, b.c, b.v, history.source, history.adjustment, at, at);
      }
      db.prepare(
        `INSERT INTO daily_bar_spans (symbol, first_date, last_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (symbol) DO UPDATE SET first_date = excluded.first_date, last_date = excluded.last_date, updated_at = excluded.updated_at`,
      ).run(symbol, span && span.first_date < from ? span.first_date : from, span && span.last_date > to ? span.last_date : to, at, at);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return {
    // Closed bars for `symbol` from `from` through yesterday (New York), ascending. Fetches only what the
    // span lacks. A failed fetch serves what SQLite has with stale: true, or rethrows when it has nothing.
    async getClosed(symbol: string, from: string): Promise<{ bars: Candle[]; stale: boolean }> {
      const to = addDays(nyDate(now()), -1);
      if (from > to) return { bars: [], stale: false };
      if (gaps(symbol, from, to).length === 0) return { bars: select(symbol, from, to), stale: false };

      return exclusive(symbol, async () => {
        const missing = gaps(symbol, from, to);
        if (missing.length > 0) {
          const fetched: Candle[] = [];
          try {
            for (const [a, b] of missing) fetched.push(...(await history.get(symbol, a, b)));
          } catch (err) {
            const bars = select(symbol, from, to);
            if (!(err instanceof UpstreamError) || bars.length === 0) throw err;
            return { bars, stale: true };
          }
          // The fetched pieces and the weekend-only pieces between them are now known, so the span is contiguous.
          save(symbol, from, to, fetched.filter((b) => nyDate(b.t) <= to));
        }
        return { bars: select(symbol, from, to), stale: false };
      });
    },
  };
}
