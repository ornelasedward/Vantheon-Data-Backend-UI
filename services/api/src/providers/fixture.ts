import { getCandles, type Candle, type Range } from '@/lib/candles';
import { getQuote, type Quote } from '@/lib/market';

// The fast-changing part of a view: one upstream read.
export interface Snapshot {
  quote: Quote;
  dayHigh: number;
  dayLow: number;
  dayVolume: number;
}

// One client per upstream; null means the provider has no such symbol.
// Providers return raw pieces; the symbols service caches each and builds the view.
export interface MarketProvider {
  name: string;
  getSnapshot(symbol: string): Promise<Snapshot | null>;
  getBars(symbol: string, range: Range): Promise<Candle[] | null>;
}

// Wraps the lib/ fixtures. A real provider sits next to this one later; this stays for tests and fallback.
export function createFixtureProvider(now: () => Date = () => new Date()): MarketProvider {
  return {
    name: 'fixture',
    async getSnapshot(symbol) {
      const quote = getQuote(symbol, now());
      const day = getCandles(symbol, '1D', now());
      if (!quote || !day) return null;
      return {
        quote,
        dayHigh: Math.max(...day.map((b) => b.h)),
        dayLow: Math.min(...day.map((b) => b.l)),
        dayVolume: day.reduce((sum, b) => sum + b.v, 0),
      };
    },
    getBars: async (symbol, range) => getCandles(symbol, range, now()),
  };
}

export const fixtureProvider = createFixtureProvider();
