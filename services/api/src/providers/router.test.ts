import { describe, expect, it } from 'vitest';
import { fixtureProvider, type MarketProvider } from './fixture';
import { createRouterProvider } from './router';

// Equity stand-in that records which symbols reached it.
function fakeEquity() {
  const seen: string[] = [];
  const provider: MarketProvider = {
    name: 'alpaca',
    getSnapshot: async (symbol) => (seen.push(symbol), fixtureProvider.getSnapshot(symbol)),
    getBars: async (symbol, range) => (seen.push(symbol), fixtureProvider.getBars(symbol, range)),
  };
  return { provider, seen };
}

describe('createRouterProvider', () => {
  it('sends crypto to the fixture and stocks to the equity provider', async () => {
    const { provider, seen } = fakeEquity();
    const router = createRouterProvider(provider);
    expect(router.name).toBe('alpaca');
    expect((await router.getSnapshot('BTC'))?.quote.source).toBe('fixture');
    await router.getBars('ETH', '1W');
    expect(seen).toEqual([]);
    await router.getSnapshot('NVDA');
    await router.getBars('MSFT', '1D');
    expect(seen).toEqual(['NVDA', 'MSFT']);
  });
});
