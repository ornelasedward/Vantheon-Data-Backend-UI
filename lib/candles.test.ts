import { describe, expect, it } from 'vitest';
import { getCandles, Range } from './candles';

const now = new Date('2026-12-01T15:07:30Z');
const counts: Record<Range, number> = { '1D': 288, '1W': 168, '1M': 30, '1Y': 365 };
const intervals: Record<Range, number> = { '1D': 5 * 60_000, '1W': 3_600_000, '1M': 86_400_000, '1Y': 86_400_000 };

describe('getCandles', () => {
  for (const range of Range.options) {
    it(`builds closed, ordered ${range} bars that end at the quote price`, () => {
      const bars = getCandles('NVDA', range, now)!;
      expect(bars).toHaveLength(counts[range]);
      for (let i = 1; i < bars.length; i++) expect(bars[i].t).toBeGreaterThan(bars[i - 1].t);
      for (const b of bars) {
        expect(b.t + intervals[range]).toBeLessThanOrEqual(now.getTime());
        expect(b.h).toBeGreaterThanOrEqual(Math.max(b.o, b.c));
        expect(b.l).toBeLessThanOrEqual(Math.min(b.o, b.c));
        expect(b.l).toBeGreaterThan(0);
      }
      expect(bars.at(-1)!.c).toBe(182.4);
    });
  }

  it('starts the 1D chart where the 24h change says it should', () => {
    const bars = getCandles('NVDA', '1D', now)!;
    expect(bars[0].o).toBe(182.4 / (1 - 1.92 / 100));
  });

  it('is deterministic per symbol', () => {
    expect(getCandles('NVDA', '1M', now)).toEqual(getCandles('nvda', '1M', now));
    expect(getCandles('NVDA', '1M', now)).not.toEqual(getCandles('AAPL', '1M', now));
  });

  it('returns null for an unknown symbol', () => {
    expect(getCandles('ZZZZ', '1D', now)).toBeNull();
  });
});
