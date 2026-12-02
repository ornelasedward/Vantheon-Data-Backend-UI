import { describe, expect, it } from 'vitest';
import type { Candle } from '../candles';
import { getQuote } from '../market';
import { applyEnvelope, mergeBar, type LiveState } from './live-quote';

const bar = (t: number, c: number): Candle => ({ t, o: c, h: c, l: c, c, v: 1 });

describe('mergeBar', () => {
  const bars = [bar(0, 1), bar(300_000, 2)];
  it('replaces the last bar when t matches', () => {
    expect(mergeBar(bars, bar(300_000, 3))).toEqual([bar(0, 1), bar(300_000, 3)]);
  });
  it('appends a newer bar', () => {
    expect(mergeBar(bars, bar(600_000, 4))).toEqual([...bars, bar(600_000, 4)]);
  });
  it('ignores an older bar', () => {
    expect(mergeBar(bars, bar(0, 9))).toBe(bars);
  });
});

describe('applyEnvelope', () => {
  const at = new Date('2026-12-01T15:00:00Z');
  const state: LiveState = { quote: getQuote('NVDA', at)! };

  it('updates price, change, asOf and source from a quote', () => {
    const next = applyEnvelope(state, { kind: 'quote', symbol: 'NVDA', price: 190, changePct24h: 2.5, asOf: '2026-12-01T15:00:05.000Z', source: 'alpaca-iex' });
    expect(next.quote).toMatchObject({ symbol: 'NVDA', name: 'NVIDIA Corp.', price: 190, changePct24h: 2.5, asOf: '2026-12-01T15:00:05.000Z', source: 'alpaca-iex' });
  });
  it('keeps the change when the push has none', () => {
    const next = applyEnvelope(state, { kind: 'quote', symbol: 'NVDA', price: 190, changePct24h: null, asOf: '2026-12-01T15:00:05.000Z', source: 'alpaca-test' });
    expect(next.quote.changePct24h).toBe(state.quote.changePct24h);
  });
  it('takes the status and the forming bar', () => {
    const live = applyEnvelope(state, { kind: 'status', symbol: 'NVDA', status: 'live', asOf: at.toISOString() });
    expect(live.status).toBe('live');
    const withBar = applyEnvelope(live, { kind: 'bar', symbol: 'NVDA', range: '1D', bar: bar(1, 190), source: 'alpaca-iex' });
    expect(withBar).toMatchObject({ status: 'live', liveBar: bar(1, 190) });
  });
  it('ignores another symbol and error envelopes', () => {
    expect(applyEnvelope(state, { kind: 'status', symbol: 'AAPL', status: 'live', asOf: at.toISOString() })).toBe(state);
    expect(applyEnvelope(state, { kind: 'error', code: 'X', message: 'y' })).toBe(state);
  });
});
