import type { Candle, Range } from '@/lib/candles';
import { buildSymbolView, type SymbolView } from '@/lib/symbol-view';
import { cached, type CacheStore } from '../cache/store';
import { keys } from '../cache/keys';
import { ApiError, UpstreamError } from '../errors';
import { isMarketOpen, nextMarketOpen } from '../market-hours';
import type { MarketProvider, Snapshot } from '../providers/fixture';

// TTLs (seconds), one per upstream call. Snapshot: live quote while the market is open (and crypto
// always); held until the next open while an equity market is closed. 1D bars: today's candles.
// 1W/1M/1Y: closed history, which never changes.
export const SNAPSHOT_TTL = 5;
export const BARS_TTL: Record<Range, number> = { '1D': 60, '1W': 14_400, '1M': 14_400, '1Y': 14_400 };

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
        throw new ApiError(502, `${name.toUpperCase()}_UPSTREAM`, `${name} provider failed`);
      }
      throw err;
    }
    if (result.value === null) throw new ApiError(404, 'SYMBOL_NOT_FOUND', `Unknown symbol ${symbol}`);
    return { value: result.value, stale: result.stale };
  }

  function snapshotTtl(snap: Snapshot | null): number {
    const at = now();
    if (snap?.quote.assetClass !== 'equity' || isMarketOpen(at)) return SNAPSHOT_TTL;
    return Math.max(SNAPSHOT_TTL, Math.ceil((nextMarketOpen(at).getTime() - at.getTime()) / 1000));
  }

  const bars = (symbol: string, range: Range) =>
    read(symbol, keys.bars(symbol, range), BARS_TTL[range], () => provider.getBars(symbol, range));

  return {
    // One cached read per upstream call; a refresh inside the bars TTL costs one snapshot call.
    async getView(symbol: string, range: Range): Promise<SymbolView> {
      const rangeBars = bars(symbol, range);
      const [snap, chart, year] = await Promise.all([
        read(symbol, keys.snapshot(symbol), snapshotTtl, () => provider.getSnapshot(symbol)),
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
  };
}
