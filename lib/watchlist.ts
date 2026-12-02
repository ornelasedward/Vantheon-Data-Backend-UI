import { z } from 'zod';
import { Quote } from './market';

// One watchlist row: membership from the database, market fields from the shared cached reads.
export const WatchlistItem = z.object({
  symbol: z.string(),
  // 0-based display order.
  position: z.number().int(),
  // null when the symbol is unknown or its provider read failed; asOf and source inside.
  quote: Quote.nullable(),
  // Previous session close, quote currency; same asOf and source as the quote.
  prevClose: z.number().positive().nullable(),
  // 1D closes, oldest first, downsampled to at most 40 points; [] when the bars read failed.
  sparkline: z.array(z.number()),
  stale: z.boolean(),
});
export type WatchlistItem = z.infer<typeof WatchlistItem>;

export const Watchlist = z.object({ id: z.uuid(), name: z.string(), items: z.array(WatchlistItem) });
export type Watchlist = z.infer<typeof Watchlist>;
