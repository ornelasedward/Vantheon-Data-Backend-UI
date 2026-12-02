import type { Candle, Range } from '@/lib/candles';
import type { SymbolView } from '@/lib/symbol-view';
import { cached, type CacheStore } from '../cache/store';
import { keys } from '../cache/keys';
import { ApiError, UpstreamError } from '../errors';
import type { MarketProvider } from '../providers/fixture';

// TTLs (seconds): quotes and stats change fast; 1D bars ~1 min; closed ranges 5 min.
export const VIEW_TTL = 5;
export const BARS_TTL: Record<Range, number> = { '1D': 60, '1W': 300, '1M': 300, '1Y': 300 };

export type SymbolsService = ReturnType<typeof createSymbolsService>;

export function createSymbolsService(provider: MarketProvider, store: CacheStore) {
  async function read<T>(symbol: string, key: string, ttlSeconds: number, load: () => Promise<T | null>) {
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

  return {
    async getView(symbol: string, range: Range): Promise<SymbolView> {
      const { value, stale } = await read(symbol, keys.symbolView(symbol, range), VIEW_TTL, () =>
        provider.getSymbolView(symbol, range),
      );
      return stale ? { ...value, stale: true } : value;
    },
    async getBars(symbol: string, range: Range): Promise<Candle[]> {
      // Bars have no stale flag; last-good bars are served as-is.
      const { value } = await read(symbol, keys.bars(symbol, range), BARS_TTL[range], () => provider.getBars(symbol, range));
      return value;
    },
  };
}
