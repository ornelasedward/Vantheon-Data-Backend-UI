import { getQuote } from '@/lib/market';
import { fixtureProvider, type MarketProvider } from './fixture';

// Routes by asset class: symbols the fixtures list as crypto go to the fallback, everything else to equities.
// Only equities have stored daily history; crypto keeps the fallback's in-memory bars.
export function createRouterProvider(equity: MarketProvider, fallback: MarketProvider = fixtureProvider): MarketProvider {
  const isCrypto = (symbol: string) => getQuote(symbol)?.assetClass === 'crypto';
  const pick = (symbol: string) => (isCrypto(symbol) ? fallback : equity);
  const history = equity.dailyHistory;
  return {
    name: equity.name,
    getSnapshot: (symbol) => pick(symbol).getSnapshot(symbol),
    getBars: (symbol, range) => pick(symbol).getBars(symbol, range),
    ...(history && {
      dailyHistory: {
        source: history.source,
        adjustment: history.adjustment,
        has: (symbol) => !isCrypto(symbol) && history.has(symbol),
        get: (symbol, from, to) => history.get(symbol, from, to),
      },
    }),
  };
}
