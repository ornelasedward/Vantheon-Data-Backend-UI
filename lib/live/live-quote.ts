import type { Candle } from '../candles';
import type { Quote } from '../market';
import type { HubEnvelope, LiveStatus } from './envelope';

export type LiveState = { quote: Quote; liveBar?: Candle; status?: LiveStatus };

// Folds one hub envelope into the card's state; envelopes for another symbol change nothing.
export function applyEnvelope(state: LiveState, e: HubEnvelope): LiveState {
  if (e.kind === 'error' || e.symbol !== state.quote.symbol) return state;
  switch (e.kind) {
    case 'quote':
      return {
        ...state,
        quote: { ...state.quote, price: e.price, changePct24h: e.changePct24h ?? state.quote.changePct24h, asOf: e.asOf, source: e.source },
      };
    case 'bar':
      return { ...state, liveBar: e.bar };
    case 'status':
      return { ...state, status: e.status };
  }
}

// The forming bar into a chart's bars: same t replaces the last bar, a newer t appends, an older one is ignored.
export function mergeBar(bars: Candle[], bar: Candle): Candle[] {
  const last = bars.at(-1);
  if (!last || bar.t > last.t) return [...bars, bar];
  if (bar.t === last.t) return [...bars.slice(0, -1), bar];
  return bars;
}
