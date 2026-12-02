import { z } from 'zod';
import { getQuote } from './market';

export const Range = z.enum(['1D', '1W', '1M', '3M', 'YTD', '1Y']);
export type Range = z.infer<typeof Range>;

// Ranges drawn from one bar per trading day.
export const DAILY_RANGES = ['1M', '3M', 'YTD', '1Y'] as const satisfies readonly Range[];
export type DailyRange = (typeof DAILY_RANGES)[number];

// t = bar open time, UTC ms.
export const Candle = z.object({ t: z.number(), o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number() });
export type Candle = z.infer<typeof Candle>;

const MINUTE = 60_000;
const DAY_MS = 86_400_000;
const nyDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });

// Calendar days back from today (New York) where each daily range starts; YTD starts on Jan 1.
const DAYS_BACK: Record<Exclude<DailyRange, 'YTD'>, number> = { '1M': 31, '3M': 92, '1Y': 366 };

// New York date where a daily range starts, 'YYYY-MM-DD'. YTD is Jan 1, so its first bar is the year's
// first trading day.
export function rangeStartDate(range: DailyRange, now: Date): string {
  const today = nyDay.format(now);
  if (range === 'YTD') return `${today.slice(0, 4)}-01-01`;
  return new Date(Date.parse(today) - DAYS_BACK[range] * DAY_MS).toISOString().slice(0, 10);
}

// Weekdays from Jan 2 through yesterday (New York year), at least 1: one fixture YTD bar per weekday.
function ytdCount(now: Date): number {
  const today = Date.parse(nyDay.format(now));
  let count = 0;
  for (let t = Date.parse(`${nyDay.format(now).slice(0, 4)}-01-02`); t < today; t += DAY_MS) {
    const weekday = new Date(t).getUTCDay();
    if (weekday !== 0 && weekday !== 6) count++;
  }
  return Math.max(1, count);
}

type Spec = { interval: number; count: number; vol: number; drift: number };
const SPECS: Record<Range, Spec | ((now: Date) => Spec)> = {
  '1D': { interval: 5 * MINUTE, count: 288, vol: 0.0015, drift: 0 },
  '1W': { interval: 60 * MINUTE, count: 168, vol: 0.004, drift: 0.06 },
  '1M': { interval: 1440 * MINUTE, count: 30, vol: 0.02, drift: 0.15 },
  '3M': { interval: 1440 * MINUTE, count: 92, vol: 0.02, drift: 0.25 },
  YTD: (now) => ({ interval: 1440 * MINUTE, count: ytdCount(now), vol: 0.025, drift: 0.45 }),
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
  const spec = SPECS[range];
  const { interval, count, vol, drift } = typeof spec === 'function' ? spec(now) : spec;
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
