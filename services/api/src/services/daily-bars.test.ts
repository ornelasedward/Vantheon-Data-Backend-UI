import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/client';
import { migrate } from '../db/migrate';
import { UpstreamError } from '../errors';
import { fakeAlpaca, json } from '../providers/__fixtures__/alpaca/fake';
import { createAlpacaProvider } from '../providers/alpaca';
import { createDailyBarsService } from './daily-bars';

// Alpaca daily history on synthetic NVDA weekday bars, a fresh :memory: db and one switchable clock.
// A switch fails the bars endpoint with a 401 (not retried).
function setup(iso: string) {
  const clock = { t: Date.parse(iso) };
  const now = () => new Date(clock.t);
  const fake = fakeAlpaca({ synthDaily: true });
  const state = { failBars: false };
  const fetch = async (input: string | URL | Request, init?: RequestInit) =>
    state.failBars && String(input).includes('/v2/stocks/bars') ? json({ message: 'unauthorized' }, 401) : fake.fetch(input, init);
  const history = createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch, now }).dailyHistory!;
  const db = openDatabase(':memory:');
  migrate(db);
  const bars = () => fake.requests.filter((r) => r.url.pathname === '/v2/stocks/bars');
  return { clock, db, state, bars, service: createDailyBarsService(db, history, now) };
}

const dates = (db: ReturnType<typeof openDatabase>) =>
  db.prepare("SELECT date FROM daily_bars WHERE symbol = 'NVDA' ORDER BY date").all().map((r) => r.date);
const span = (db: ReturnType<typeof openDatabase>) =>
  db.prepare("SELECT first_date, last_date FROM daily_bar_spans WHERE symbol = 'NVDA'").get();

describe('daily bars service', () => {
  it('fills an empty db once, stores closed weekday bars and records the span', async () => {
    const { db, bars, service } = setup('2026-12-01T15:00:00Z'); // Tue 10:00 New York
    const { bars: got, stale } = await service.getClosed('NVDA', '2026-11-20');
    expect(stale).toBe(false);
    expect(bars()).toHaveLength(1);
    expect(bars()[0].url.searchParams.get('start')).toBe('2026-11-20');
    expect(bars()[0].url.searchParams.get('end')).toBe('2026-11-30');
    const expected = ['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30'];
    expect(dates(db)).toEqual(expected);
    expect(got).toHaveLength(expected.length);
    expect(span(db)).toEqual({ first_date: '2026-11-20', last_date: '2026-11-30' });
    const row = db.prepare("SELECT source, adjustment FROM daily_bars WHERE symbol = 'NVDA' LIMIT 1").get();
    expect(row).toEqual({ source: 'alpaca-iex', adjustment: 'split' });
  });

  it('never stores today or later, even when the provider returns today', async () => {
    const { db, service } = setup('2026-12-01T15:00:00Z');
    await service.getClosed('NVDA', '2026-11-01');
    const late = db.prepare("SELECT COUNT(*) AS n FROM daily_bars WHERE date >= '2026-12-01'").get();
    expect(late).toEqual({ n: 0 });
  });

  it('a weekend-only gap makes no call', async () => {
    const { clock, bars, service } = setup('2026-11-28T15:00:00Z'); // Sat: span through Fri 11-27
    await service.getClosed('NVDA', '2026-11-02');
    expect(bars()).toHaveLength(1);
    clock.t = Date.parse('2026-11-30T15:00:00Z'); // Mon 10:00 New York: Sat-Sun missing
    const { bars: got } = await service.getClosed('NVDA', '2026-11-02');
    expect(bars()).toHaveLength(1);
    expect(got.length).toBeGreaterThan(0);
  });

  it('a holiday is probed once, then known through the span', async () => {
    const { clock, db, bars, service } = setup('2026-11-26T15:00:00Z'); // Thu: span through Wed 11-25
    await service.getClosed('NVDA', '2026-11-02');
    clock.t = Date.parse('2026-11-27T15:00:00Z'); // Fri: Thanksgiving 11-26 missing, a weekday
    await service.getClosed('NVDA', '2026-11-02');
    expect(bars()).toHaveLength(2);
    expect(bars()[1].url.searchParams.get('start')).toBe('2026-11-26');
    expect(bars()[1].url.searchParams.get('end')).toBe('2026-11-26');
    expect(span(db)).toEqual({ first_date: '2026-11-02', last_date: '2026-11-26' });
    await service.getClosed('NVDA', '2026-11-02');
    expect(bars()).toHaveLength(2);
  });

  it('a left-side miss fetches only the missing head', async () => {
    const { db, bars, service } = setup('2026-12-01T15:00:00Z');
    await service.getClosed('NVDA', '2026-11-02');
    await service.getClosed('NVDA', '2026-10-01');
    expect(bars()).toHaveLength(2);
    expect(bars()[1].url.searchParams.get('start')).toBe('2026-10-01');
    expect(bars()[1].url.searchParams.get('end')).toBe('2026-11-01');
    expect(span(db)).toEqual({ first_date: '2026-10-01', last_date: '2026-11-30' });
    // A later, shorter range is a pure read.
    await service.getClosed('NVDA', '2026-11-15');
    expect(bars()).toHaveLength(2);
  });

  it('10 concurrent reads on an empty db make 1 bars request and agree', async () => {
    const { bars, service } = setup('2026-12-01T15:00:00Z');
    const results = await Promise.all(Array.from({ length: 10 }, () => service.getClosed('NVDA', '2025-11-30')));
    expect(bars()).toHaveLength(1);
    for (const r of results) expect(r).toEqual(results[0]);
  });

  it('a failed gap fill serves what SQLite has as stale, and rethrows with nothing stored', async () => {
    const { clock, db, state, service } = setup('2026-11-25T15:00:00Z');
    await service.getClosed('NVDA', '2026-11-02');
    clock.t = Date.parse('2026-12-01T15:00:00Z');
    state.failBars = true;
    const { bars, stale } = await service.getClosed('NVDA', '2026-11-02');
    expect(stale).toBe(true);
    expect(bars.length).toBe(17); // weekdays Mon 11-02 .. Tue 11-24
    expect(span(db)).toEqual({ first_date: '2026-11-02', last_date: '2026-11-24' });

    const empty = setup('2026-12-01T15:00:00Z');
    empty.state.failBars = true;
    await expect(empty.service.getClosed('NVDA', '2026-11-02')).rejects.toBeInstanceOf(UpstreamError);
    expect(span(empty.db)).toBeUndefined();
  });

  it('returns nothing and calls nothing when the range starts today', async () => {
    const { bars, service } = setup('2026-01-01T15:00:00Z');
    expect(await service.getClosed('NVDA', '2026-01-01')).toEqual({ bars: [], stale: false });
    expect(bars()).toHaveLength(0);
  });
});
