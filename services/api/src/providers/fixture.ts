import { getCandles, type Candle, type Range } from '@/lib/candles';
import { getSymbolView, type SymbolView } from '@/lib/symbol-view';

// One client per upstream; null means the provider has no such symbol.
export interface MarketProvider {
  name: string;
  getSymbolView(symbol: string, range: Range): Promise<SymbolView | null>;
  getBars(symbol: string, range: Range): Promise<Candle[] | null>;
}

// Wraps the lib/ fixtures. A real provider sits next to this one later; this stays for tests and fallback.
export const fixtureProvider: MarketProvider = {
  name: 'fixture',
  getSymbolView: async (symbol, range) => getSymbolView(symbol, range),
  getBars: async (symbol, range) => getCandles(symbol, range),
};
