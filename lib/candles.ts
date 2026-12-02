import { z } from 'zod';
import { getQuote } from './market';

export const Range = z.enum(['1D', '1W', '1M', '1Y']);
export type Range = z.infer<typeof Range>;

// t = bar open time, UTC ms.
export const Candle = z.object({ t: z.number(), o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number() });
export type Candle = z.infer<typeof Candle>;

const MINUTE = 60_000;
const SPECS: Record<Range, { interval: number; count: number; vol: number; drift: number }> = {
  '1D': { interval: 5 * MINUTE, count: 288, vol: 0.0015, drift: 0 },
  '1W': { interval: 60 * MINUTE, count: 168, vol: 0.004, drift: 0.06 },
  '1M': { interval: 1440 * MINUTE, count: 30, vol: 0.02, drift: 0.15 },
  '1Y': { interval: 1440 * MINUTE, count: 365, vol: 0.025, drift: 0.5 },
};

// Roughly $40M traded per 5 minutes, scaled by bar length.
const NOTIONAL_PER_5M = 40_000_000;

function seededRandom(seed: string) {
  let a = 0;
  for (const ch of seed) a = (Math.imul(a, 31) + ch.charCodeAt(0)) | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Fixture candles: a seeded random walk pinned so the last close is the quote price
// (and the 1D chart opens at the price implied by the 24h change). A real provider replaces this.
export function getCandles(symbol: string, range: Range, now: Date = new Date()): Candle[] | null {
  const quote = getQuote(symbol, now);
  if (!quote) return null;
  const { interval, count, vol, drift } = SPECS[range];
  const rand = seededRandom(`${quote.symbol}:${range}`);

  const end = quote.price;
  const start = range === '1D' ? end / (1 + quote.changePct24h / 100) : end * Math.exp((rand() - 0.5) * 2 * drift);

  // Brownian bridge in log space from start to end.
  const walk = [0];
  for (let i = 1; i <= count; i++) walk.push(walk[i - 1] + (rand() - 0.5) * 2 * vol);
  const total = Math.log(end / start);
  const path = walk.map((w, i) => start * Math.exp(w + (i / count) * (total - walk[count])));

  const lastClose = Math.floor(now.getTime() / interval) * interval;
  const bars: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const o = i === 0 ? start : bars[i - 1].c;
    const c = i === count - 1 ? end : path[i + 1];
    const h = Math.max(o, c) * (1 + rand() * vol);
    const l = Math.min(o, c) * (1 - rand() * vol);
    const v = Math.round(((NOTIONAL_PER_5M * interval) / (5 * MINUTE) / c) * (0.5 + rand()));
    bars.push({ t: lastClose - (count - i) * interval, o, h, l, c, v });
  }
  return bars;
}
