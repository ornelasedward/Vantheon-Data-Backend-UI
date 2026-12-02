import { describe, expect, it } from 'vitest';
import { getCandles, Range, rangeStartDate } from './candles';

const now = new Date('2026-12-01T15:07:30Z');
// YTD: one bar per weekday from Fri 2026-01-02 through Mon 2026-11-30.
const counts: Record<Range, number> = { '1D': 288, '1W': 168, '1M': 30, '3M': 92, YTD: 237, '1Y': 365 };
const DAY = 86_400_000;
const intervals: Record<Range, number> = { '1D': 5 * 60_000, '1W': 3_600_000, '1M': DAY, '3M': DAY, YTD: DAY, '1Y': DAY };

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

  it('builds one YTD bar on the first weekday of a year, the minimum', () => {
    expect(getCandles('NVDA', 'YTD', new Date('2026-01-02T15:00:00Z'))).toHaveLength(1);
    expect(getCandles('NVDA', 'YTD', new Date('2026-01-05T15:00:00Z'))).toHaveLength(1); // Mon: Fri 01-02 only
    expect(getCandles('NVDA', 'YTD', new Date('2026-01-06T15:00:00Z'))).toHaveLength(2);
  });
});

describe('rangeStartDate', () => {
  it('counts calendar days back from the New York date, and YTD from Jan 1', () => {
    expect(rangeStartDate('1M', now)).toBe('2026-10-31');
    expect(rangeStartDate('3M', now)).toBe('2026-08-31');
    expect(rangeStartDate('YTD', now)).toBe('2026-01-01');
    expect(rangeStartDate('1Y', now)).toBe('2025-11-30');
  });
  it('uses the New York date, not the UTC one', () => {
    // 2027-01-01 03:00 UTC is still 2026-12-31 in New York.
    expect(rangeStartDate('YTD', new Date('2027-01-01T03:00:00Z'))).toBe('2026-01-01');
    expect(rangeStartDate('1M', new Date('2026-12-02T03:00:00Z'))).toBe('2026-10-31');
  });
});
