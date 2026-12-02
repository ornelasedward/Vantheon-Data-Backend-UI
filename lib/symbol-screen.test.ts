import { describe, expect, it } from 'vitest';
import { LIVE_MAX_POINTS, liveSeries, todayChange } from './symbol-screen';

describe('todayChange', () => {
  it('is the dollar and percent move from the previous close', () => {
    expect(todayChange(110, 100)).toEqual({ abs: 10, pct: 10 });
    expect(todayChange(90, 100)).toEqual({ abs: -10, pct: -10 });
  });
});

describe('liveSeries', () => {
  it('appends tick prices to the seed closes', () => {
    const ticks = [
      { price: 4, asOf: '2026-12-01T15:00:01Z' },
      { price: 5, asOf: '2026-12-01T15:00:02Z' },
    ];
    expect(liveSeries([1, 2, 3], ticks)).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps only the newest 300 points', () => {
    const ticks = Array.from({ length: 400 }, (_, i) => ({ price: i, asOf: new Date(i * 1000).toISOString() }));
    const series = liveSeries([-1, -2], ticks);
    expect(LIVE_MAX_POINTS).toBe(300);
    expect(series).toHaveLength(300);
    expect(series[0]).toBe(100);
    expect(series.at(-1)).toBe(399);
  });
});
