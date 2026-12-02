import type { DatabaseSync } from 'node:sqlite';
import { Watchlist, type WatchlistItem } from '@/lib/watchlist';
import { ApiError } from '../errors';
import type { SymbolsService } from './symbols';

export type WatchlistsService = ReturnType<typeof createWatchlistsService>;

type Logger = { warn(obj: object, msg: string): void };

// Sparkline points per row: enough for the shape at row height, small enough for a list.
export const SPARKLINE_POINTS = 40;

// Evenly spaced points, first and last kept; a series already short enough is returned as is.
export function downsample(values: number[], max: number): number[] {
  if (values.length <= max) return values;
  return Array.from({ length: max }, (_, i) => values[Math.round((i * (values.length - 1)) / (max - 1))]);
}

// An unknown symbol (404) is an expected row state; anything else is worth a warning.
function logRowError(log: Logger | undefined, symbol: string, err: unknown) {
  if (err instanceof ApiError && err.status === 404) return;
  log?.warn({ err, symbol }, 'watchlist row: market read failed');
}

// Watchlist membership in SQLite (private: the route never lets a shared cache store it). Each row's market
// fields come from the symbols service's cached reads, so the list adds no cache keys and no upstream calls
// beyond what a symbol view would make. A row whose read fails comes back without a quote; the list still loads.
export function createWatchlistsService(db: DatabaseSync, symbols: SymbolsService, log?: Logger) {
  async function item(symbol: string, position: number): Promise<WatchlistItem> {
    const [snap, bars] = await Promise.allSettled([symbols.getSnapshot(symbol), symbols.getBars(symbol, '1D')]);
    if (snap.status === 'rejected') logRowError(log, symbol, snap.reason);
    if (bars.status === 'rejected') logRowError(log, symbol, bars.reason);
    if (snap.status === 'rejected') return { symbol, position, quote: null, prevClose: null, sparkline: [], stale: false };
    return {
      symbol,
      position,
      quote: snap.value.value.quote,
      prevClose: snap.value.value.prevClose,
      sparkline: bars.status === 'fulfilled' ? downsample(bars.value.map((b) => b.c), SPARKLINE_POINTS) : [],
      stale: snap.value.stale,
    };
  }

  return {
    // The one default list; user_id NULL until auth exists.
    async getDefault(): Promise<Watchlist> {
      const list = db
        .prepare('SELECT id, name FROM watchlists WHERE user_id IS NULL AND is_default = 1 AND deleted_at IS NULL')
        .get() as { id: string; name: string } | undefined;
      if (!list) throw new ApiError(404, 'WATCHLIST_NOT_FOUND', 'Watchlist not found');
      const rows = db
        .prepare('SELECT symbol, position FROM watchlist_items WHERE watchlist_id = ? AND deleted_at IS NULL ORDER BY position')
        .all(list.id) as { symbol: string; position: number }[];
      const items = await Promise.all(rows.map((r) => item(r.symbol, r.position)));
      return Watchlist.parse({ id: list.id, name: list.name, items });
    },
  };
}
