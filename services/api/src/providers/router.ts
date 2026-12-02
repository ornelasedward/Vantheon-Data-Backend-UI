import { getQuote } from '@/lib/market';
import { fixtureProvider, type MarketProvider } from './fixture';

// Routes by asset class: symbols the fixtures list as crypto go to the fallback, everything else to equities.
export function createRouterProvider(equity: MarketProvider, fallback: MarketProvider = fixtureProvider): MarketProvider {
  const pick = (symbol: string) => (getQuote(symbol)?.assetClass === 'crypto' ? fallback : equity);
  return {
    name: equity.name,
    getSnapshot: (symbol) => pick(symbol).getSnapshot(symbol),
    getBars: (symbol, range) => pick(symbol).getBars(symbol, range),
  };
}
