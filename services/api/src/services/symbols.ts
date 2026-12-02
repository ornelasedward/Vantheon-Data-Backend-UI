import type { Candle, Range } from '@/lib/candles';
import { buildSymbolView, type SymbolView } from '@/lib/symbol-view';
import { cached, type CacheStore } from '../cache/store';
import { keys } from '../cache/keys';
import { ApiError, UpstreamError } from '../errors';
import { isMarketOpen, nextMarketOpen } from '../market-hours';
import type { MarketProvider, Snapshot } from '../providers/fixture';

// TTLs (seconds), one per upstream call. Snapshot: live quote while the market is open (and crypto
// always); held until the next open while an equity market is closed. 1D bars: today's candles.
// 1M/1Y: closed history, which never changes. 1W: its last hourly bar forms during a session, so 5 min
// while the market is open; 4 h (and never past the next open) while it is closed.
export const SNAPSHOT_TTL = 5;
export const BARS_TTL: Record<Range, number> = { '1D': 60, '1W': 14_400, '1M': 14_400, '1Y': 14_400 };
export const BARS_1W_OPEN_TTL = 300;

const secondsUntilOpen = (at: Date) => Math.ceil((nextMarketOpen(at).getTime() - at.getTime()) / 1000);

export type SymbolsService = ReturnType<typeof createSymbolsService>;

export function createSymbolsService(provider: MarketProvider, store: CacheStore, now: () => Date = () => new Date()) {
  async function read<T>(
    symbol: string,
    key: string,
    ttlSeconds: number | ((value: T | null) => number),
    load: () => Promise<T | null>,
  ) {
    let result: { value: T | null; stale: boolean };
    try {
      result = await cached(store, key, ttlSeconds, load);
    } catch (err) {
      if (err instanceof UpstreamError) {
        const name = err.provider ?? provider.name;
        throw new ApiError(502, `${name.toUpperCase()}_UPSTREAM`, `${name} provider failed`, {}, 'upstream');
      }
      throw err;
    }
    if (result.value === null) throw new ApiError(404, 'SYMBOL_NOT_FOUND', `Unknown symbol ${symbol}`);
    return { value: result.value, stale: result.stale };
  }

  function snapshotTtl(snap: Snapshot | null): number {
    const at = now();
    if (snap?.quote.assetClass !== 'equity' || isMarketOpen(at)) return SNAPSHOT_TTL;
    return Math.max(SNAPSHOT_TTL, secondsUntilOpen(at));
  }

  function barsTtl(range: Range): number {
    if (range !== '1W') return BARS_TTL[range];
    const at = now();
    if (isMarketOpen(at)) return BARS_1W_OPEN_TTL;
    return Math.min(BARS_TTL['1W'], secondsUntilOpen(at));
  }

  const bars = (symbol: string, range: Range) =>
    read(symbol, keys.bars(symbol, range), () => barsTtl(range), () => provider.getBars(symbol, range));
  const snapshot = (symbol: string) => read(symbol, keys.snapshot(symbol), snapshotTtl, () => provider.getSnapshot(symbol));

  return {
    // One cached read per upstream call; a refresh inside the bars TTL costs one snapshot call.
    async getView(symbol: string, range: Range): Promise<SymbolView> {
      const rangeBars = bars(symbol, range);
      const [snap, chart, year] = await Promise.all([
        snapshot(symbol),
        rangeBars,
        range === '1Y' ? rangeBars : bars(symbol, '1Y'),
      ]);
      return buildSymbolView(snap.value, range, chart.value, year.value, snap.stale || chart.stale || year.stale);
    },
    async getBars(symbol: string, range: Range): Promise<Candle[]> {
      // Bars have no stale flag; last-good bars are served as-is.
      const { value } = await bars(symbol, range);
      return value;
    },
    // The live layer (services/live.ts) reads and writes the same snapshot entry, so REST and the stream agree.
    getSnapshot: snapshot,
    // A fresh provider read stored over the cached snapshot; used after the stream reconnects.
    async refreshSnapshot(symbol: string): Promise<Snapshot | null> {
      const snap = await provider.getSnapshot(symbol);
      if (snap) await store.set(keys.snapshot(symbol), snap, snapshotTtl(snap));
      return snap;
    },
    // Write-through of one streamed trade into the cached snapshot; null (nothing written) when no
    // snapshot is cached, so the next REST read loads one. Kept fresh for SNAPSHOT_TTL while trades flow.
    async applyTrade(symbol: string, t: { price: number; size: number; at: string }, prevClose: number): Promise<Snapshot | null> {
      const key = keys.snapshot(symbol);
      const snap = await store.get<Snapshot>(key);
      if (!snap) return null;
      const next: Snapshot = {
        quote: { ...snap.quote, price: t.price, changePct24h: (t.price / prevClose - 1) * 100, asOf: t.at, marketOpen: true },
        dayHigh: Math.max(snap.dayHigh, t.price),
        dayLow: Math.min(snap.dayLow, t.price),
        dayVolume: snap.dayVolume + t.size,
      };
      await store.set(key, next, SNAPSHOT_TTL);
      return next;
    },
  };
}
