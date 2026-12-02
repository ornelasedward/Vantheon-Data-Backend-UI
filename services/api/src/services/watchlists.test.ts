import { describe, expect, it } from 'vitest';
import { Watchlist } from '@/lib/watchlist';
import { MemoryCacheStore } from '../cache/store';
import { openDatabase } from '../db/client';
import { migrate } from '../db/migrate';
import { ApiError } from '../errors';
import { createFixtureProvider } from '../providers/fixture';
import { createSymbolsService } from './symbols';
import { createWatchlistsService, downsample } from './watchlists';

const NOW = new Date('2026-12-01T15:00:00.000Z');
const SEEDED = ['NVDA', 'AAPL', 'TSLA', 'MSFT', 'AMZN'];

function setup() {
  const db = openDatabase(':memory:');
  migrate(db);
  const symbols = createSymbolsService(createFixtureProvider(() => NOW), new MemoryCacheStore(() => NOW.getTime()), () => NOW);
  const listId = (db.prepare('SELECT id FROM watchlists WHERE is_default = 1').get() as { id: string }).id;
  return { db, listId, service: createWatchlistsService(db, symbols) };
}

describe('watchlists service', () => {
  it('returns the seeded default list in order, each row with a sourced quote and a short sparkline', async () => {
    const { service } = setup();
    const list = Watchlist.parse(await service.getDefault());
    expect(list.items.map((i) => i.symbol)).toEqual(SEEDED);
    expect(list.items.map((i) => i.position)).toEqual([0, 1, 2, 3, 4]);
    for (const item of list.items) {
      expect(item.quote?.asOf).toBe(NOW.toISOString());
      expect(item.quote?.source).toBe('fixture');
      expect(item.prevClose).toBeGreaterThan(0);
      expect(item.sparkline.length).toBeGreaterThan(1);
      expect(item.sparkline.length).toBeLessThanOrEqual(40);
      // The sparkline ends at the quote price (fixture 1D bars close on it).
      expect(item.sparkline.at(-1)).toBe(item.quote?.price);
    }
  });

  it('an unknown symbol comes back without a quote while the other rows keep theirs', async () => {
    const { db, listId, service } = setup();
    db.prepare('INSERT INTO watchlist_items (id, watchlist_id, symbol, position) VALUES (?, ?, ?, 5)').run(crypto.randomUUID(), listId, 'ZZZZ');
    const { items } = await service.getDefault();
    expect(items.map((i) => i.symbol)).toEqual([...SEEDED, 'ZZZZ']);
    expect(items.at(-1)).toEqual({ symbol: 'ZZZZ', position: 5, quote: null, prevClose: null, sparkline: [], stale: false });
    expect(items.slice(0, 5).every((i) => i.quote !== null)).toBe(true);
  });

  it('hides a soft-deleted row', async () => {
    const { db, listId, service } = setup();
    db.prepare("UPDATE watchlist_items SET deleted_at = ? WHERE watchlist_id = ? AND symbol = 'TSLA'").run(NOW.toISOString(), listId);
    const { items } = await service.getDefault();
    expect(items.map((i) => i.symbol)).toEqual(['NVDA', 'AAPL', 'MSFT', 'AMZN']);
  });

  it('is 404 WATCHLIST_NOT_FOUND when there is no default list', async () => {
    const { db, listId, service } = setup();
    db.prepare('UPDATE watchlists SET deleted_at = ? WHERE id = ?').run(NOW.toISOString(), listId);
    await expect(service.getDefault()).rejects.toSatisfy((err) => err instanceof ApiError && err.status === 404 && err.code === 'WATCHLIST_NOT_FOUND');
  });
});

describe('downsample', () => {
  it('keeps short series and picks evenly spaced points, first and last included', () => {
    expect(downsample([1, 2, 3], 40)).toEqual([1, 2, 3]);
    const long = Array.from({ length: 288 }, (_, i) => i);
    const short = downsample(long, 40);
    expect(short).toHaveLength(40);
    expect(short[0]).toBe(0);
    expect(short.at(-1)).toBe(287);
  });
});
