import { describe, expect, it } from 'vitest';
import { fixtureProvider, type MarketProvider } from './fixture';
import { createRouterProvider } from './router';

// Equity stand-in that records which symbols reached it.
function fakeEquity() {
  const seen: string[] = [];
  const provider: MarketProvider = {
    name: 'alpaca',
    getSymbolView: async (symbol, range) => (seen.push(symbol), fixtureProvider.getSymbolView(symbol, range)),
    getBars: async (symbol, range) => (seen.push(symbol), fixtureProvider.getBars(symbol, range)),
  };
  return { provider, seen };
}

describe('createRouterProvider', () => {
  it('sends crypto to the fixture and stocks to the equity provider', async () => {
    const { provider, seen } = fakeEquity();
    const router = createRouterProvider(provider);
    expect(router.name).toBe('alpaca');
    expect((await router.getSymbolView('BTC', '1M'))?.quote.source).toBe('fixture');
    await router.getBars('ETH', '1W');
    expect(seen).toEqual([]);
    await router.getSymbolView('NVDA', '1M');
    await router.getBars('MSFT', '1D');
    expect(seen).toEqual(['NVDA', 'MSFT']);
  });
});
