import { describe, expect, it } from 'vitest';
import { formatStat, getSymbolView, SymbolView } from './symbol-view';
import { money } from './format';

const now = new Date('2026-12-01T15:00:00Z');

describe('getSymbolView', () => {
  it('returns a schema-valid, stamped view', () => {
    const view = getSymbolView('NVDA', '1M', now)!;
    expect(() => SymbolView.parse(view)).not.toThrow();
    expect(view.quote).toMatchObject({ source: 'fixture', asOf: '2026-12-01T15:00:00.000Z' });
    expect(view.summary).toMatchObject({ asOf: '2026-12-01T15:00:00.000Z', model: 'template' });
    expect(view.bars).toHaveLength(30);
    expect(view.stats.map((s) => s.label)).toEqual(['Day high', 'Day low', '24h volume', '52w high', '52w low']);
    expect(view.stale).toBe(false);
  });

  it('sets prevClose so the price over it is the 24h change', () => {
    for (const symbol of ['AAPL', 'NVDA', 'TSLA', 'BTC', 'ETH']) {
      const { quote, prevClose } = getSymbolView(symbol, '1D', now)!;
      expect((quote.price / prevClose! - 1) * 100).toBeCloseTo(quote.changePct24h, 9);
    }
  });

  it('returns null for an unknown symbol', () => {
    expect(getSymbolView('ZZZZ', '1M', now)).toBeNull();
  });
});

describe('summarize', () => {
  it('only uses numbers from the quote and stats', () => {
    const { quote, stats, summary } = getSymbolView('NVDA', '1M', now)!;
    const sources = [money(quote.price), Math.abs(quote.changePct24h).toFixed(2), ...stats.map(formatStat)];
    const numbers = summary.text.match(/[\d,]+\.?\d*/g) ?? [];
    expect(numbers.length).toBeGreaterThan(0);
    for (const n of numbers) expect(sources.some((s) => s.includes(n))).toBe(true);
    expect(summary.text).toContain('NVIDIA Corp. is down 1.92% today at $182.40.');
  });
});
