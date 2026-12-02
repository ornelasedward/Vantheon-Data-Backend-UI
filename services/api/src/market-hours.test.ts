import { describe, expect, it } from 'vitest';
import { addDays, hasWeekday, isMarketOpen, nextMarketOpen, nyDate } from './market-hours';

describe('isMarketOpen', () => {
  it('is true only on weekdays 09:30-16:00 New York', () => {
    expect(isMarketOpen(new Date('2026-12-01T14:29:00Z'))).toBe(false); // Tue 09:29
    expect(isMarketOpen(new Date('2026-12-01T14:30:00Z'))).toBe(true); // Tue 09:30
    expect(isMarketOpen(new Date('2026-12-01T20:59:00Z'))).toBe(true); // Tue 15:59
    expect(isMarketOpen(new Date('2026-12-01T21:00:00Z'))).toBe(false); // Tue 16:00
    expect(isMarketOpen(new Date('2026-12-05T15:00:00Z'))).toBe(false); // Sat 10:00
  });
});

describe('nextMarketOpen', () => {
  const next = (iso: string) => nextMarketOpen(new Date(iso)).toISOString();

  it('is the next weekday 09:30 New York', () => {
    expect(next('2026-12-01T22:00:00Z')).toBe('2026-12-02T14:30:00.000Z'); // Tue 17:00 -> Wed
    expect(next('2026-12-01T15:00:00Z')).toBe('2026-12-02T14:30:00.000Z'); // Tue during the session -> Wed
  });
  it('is later the same day before 09:30', () => {
    expect(next('2026-12-01T13:00:00Z')).toBe('2026-12-01T14:30:00.000Z'); // Tue 08:00
    expect(next('2026-12-01T04:00:00Z')).toBe('2026-12-01T14:30:00.000Z'); // Mon 23:00 New York -> Tue
  });
  it('is strictly after `at`', () => {
    expect(next('2026-12-01T14:30:00Z')).toBe('2026-12-02T14:30:00.000Z');
  });
  it('skips the weekend', () => {
    expect(next('2026-12-04T21:30:00Z')).toBe('2026-12-07T14:30:00.000Z'); // Fri after close -> Mon
    expect(next('2026-12-05T15:00:00Z')).toBe('2026-12-07T14:30:00.000Z'); // Sat
    expect(next('2026-12-06T23:00:00Z')).toBe('2026-12-07T14:30:00.000Z'); // Sun 18:00
  });
  it('follows the DST switch', () => {
    // Clocks go forward Sun 2026-03-08: Fri open is 14:30Z (EST), Mon open is 13:30Z (EDT).
    expect(next('2026-03-06T21:30:00Z')).toBe('2026-03-09T13:30:00.000Z');
    // Clocks go back Sun 2026-11-01: Fri open is 13:30Z (EDT), Mon open is 14:30Z (EST).
    expect(next('2026-10-30T21:00:00Z')).toBe('2026-11-02T14:30:00.000Z');
  });
});

describe('nyDate, addDays, hasWeekday', () => {
  it('nyDate is the New York calendar date', () => {
    expect(nyDate(new Date('2026-12-01T15:00:00Z'))).toBe('2026-12-01');
    expect(nyDate(new Date('2026-12-02T03:00:00Z'))).toBe('2026-12-01'); // 22:00 the evening before
    expect(nyDate(Date.UTC(2026, 10, 30, 5))).toBe('2026-11-30'); // Alpaca daily bar t = NY midnight
  });
  it('addDays crosses months, years and DST without drifting', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2026-11-01', 1)).toBe('2026-11-02');
    expect(addDays('2026-03-08', -92)).toBe('2025-12-06');
  });
  it('hasWeekday is false only for a span of Saturday and/or Sunday', () => {
    expect(hasWeekday('2026-11-28', '2026-11-29')).toBe(false); // Sat-Sun
    expect(hasWeekday('2026-11-29', '2026-11-29')).toBe(false); // Sun
    expect(hasWeekday('2026-11-28', '2026-11-30')).toBe(true); // Sat-Mon
    expect(hasWeekday('2026-11-26', '2026-11-26')).toBe(true); // Thanksgiving: no holiday calendar
    expect(hasWeekday('2026-11-30', '2026-11-29')).toBe(false); // empty span
  });
});
