import { getCandles, type Candle, type Range } from '@/lib/candles';
import { getQuote, type Quote } from '@/lib/market';

// The fast-changing part of a view: one upstream read.
export interface Snapshot {
  quote: Quote;
  dayHigh: number;
  dayLow: number;
  dayVolume: number;
  // Previous session close.
  prevClose: number;
  // Today's forming daily bar (New York date = today), or null outside a trading day. Never persisted.
  todayBar: Candle | null;
}

// Closed daily bars, the history the API keeps in SQLite (services/daily-bars.ts).
export interface DailyHistory {
  // Stored with each bar: where it came from and how its prices are adjusted.
  source: string;
  adjustment: 'raw' | 'split';
  // False for symbols that keep the in-memory getBars path (crypto, fixtures).
  has(symbol: string): boolean;
  // Closed daily bars for New York dates from..to inclusive ('YYYY-MM-DD'), ascending; [] when none.
  // Throws UpstreamError.
  get(symbol: string, from: string, to: string): Promise<Candle[]>;
}

// One client per upstream; null means the provider has no such symbol.
// Providers return raw pieces; the symbols service caches each and builds the view.
export interface MarketProvider {
  name: string;
  getSnapshot(symbol: string): Promise<Snapshot | null>;
  getBars(symbol: string, range: Range): Promise<Candle[] | null>;
  dailyHistory?: DailyHistory;
}

// One row of the tradable US equity list; name as the provider gives it.
// Class: shared, slow (symbol list). Truth: Alpaca Trading API. Cache: 24 h, last-good on failure.
export interface Asset {
  symbol: string;
  name: string;
}

// Throws UpstreamError.
export interface AssetsProvider {
  name: string;
  listAssets(): Promise<Asset[]>;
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
        prevClose: quote.price / (1 + quote.changePct24h / 100),
        todayBar: null,
      };
    },
    getBars: async (symbol, range) => getCandles(symbol, range, now()),
  };
}

export const fixtureProvider = createFixtureProvider();
