import { describe, expect, it } from 'vitest';
import { getQuote, resolveSymbol } from './market';

describe('resolveSymbol', () => {
  it('finds a ticker or a company name', () => {
    expect(resolveSymbol('how is NVDA doing?')).toBe('NVDA');
    expect(resolveSymbol('what about bitcoin')).toBe('BTC');
  });
  it('returns null for unknown assets', () => {
    expect(resolveSymbol('how is the weather')).toBeNull();
  });
});

describe('getQuote', () => {
  it('stamps source and time', () => {
    const q = getQuote('AAPL', new Date('2026-12-01T15:00:00Z'));
    expect(q).toMatchObject({ symbol: 'AAPL', source: 'fixture', asOf: '2026-12-01T15:00:00.000Z' });
  });
  it('returns null for an unknown symbol', () => {
    expect(getQuote('ZZZZ')).toBeNull();
  });
});
