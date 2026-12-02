import { z } from 'zod';
import { Candle, getCandles, Range } from './candles';
import { getQuote, Quote } from './market';
import { money } from './format';

export const Stat = z.object({ label: z.string(), value: z.union([z.number(), z.string()]), unit: z.string().optional() });
export type Stat = z.infer<typeof Stat>;

export const SymbolView = z.object({
  quote: Quote,
  range: Range,
  bars: z.array(Candle),
  stats: z.array(Stat),
  // Previous session close, quote currency; same asOf and source as the quote. Optional only so views
  // already stored in messages still parse; buildSymbolView always sets it.
  prevClose: z.number().positive().optional(),
  summary: z.object({ text: z.string(), asOf: z.string(), model: z.literal('template') }),
  stale: z.boolean(),
});
export type SymbolView = z.infer<typeof SymbolView>;

export function formatStat(stat: Stat): string {
  if (typeof stat.value === 'string') return stat.value;
  if (stat.unit === 'USD') return money(stat.value);
  return stat.value.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 2 });
}

// Template summary (no LLM here): every number comes from the quote or the stats.
export function summarize(quote: Quote, stats: Stat[]): string {
  const stat = (label: string) => formatStat(stats.find((s) => s.label === label)!);
  const dir = quote.changePct24h >= 0 ? 'up' : 'down';
  return (
    `${quote.name} is ${dir} ${Math.abs(quote.changePct24h).toFixed(2)}% today at ${money(quote.price)}. ` +
    `Today it ranged from ${stat('Day low')} to ${stat('Day high')}. ` +
    `Over the past year it traded between ${stat('52w low')} and ${stat('52w high')}.`
  );
}

// One assembler for every source: the day range comes from the snapshot, the 52w range from 1Y bars.
export function buildSymbolView(
  s: { quote: Quote; dayHigh: number; dayLow: number; dayVolume: number; prevClose: number },
  range: Range,
  bars: Candle[],
  yearBars: Candle[],
  stale = false,
): SymbolView {
  // Include the day range so the 52w range always contains it.
  const stats: Stat[] = [
    { label: 'Day high', value: s.dayHigh, unit: 'USD' },
    { label: 'Day low', value: s.dayLow, unit: 'USD' },
    { label: '24h volume', value: s.dayVolume },
    { label: '52w high', value: Math.max(s.dayHigh, ...yearBars.map((b) => b.h)), unit: 'USD' },
    { label: '52w low', value: Math.min(s.dayLow, ...yearBars.map((b) => b.l)), unit: 'USD' },
  ];

  return SymbolView.parse({
    quote: s.quote,
    range,
    bars,
    stats,
    prevClose: s.prevClose,
    summary: { text: summarize(s.quote, stats), asOf: s.quote.asOf, model: 'template' },
    stale,
  });
}

export function getSymbolView(symbol: string, range: Range = '1M', now: Date = new Date()): SymbolView | null {
  const quote = getQuote(symbol, now);
  const bars = getCandles(symbol, range, now);
  const day = getCandles(symbol, '1D', now);
  const year = getCandles(symbol, '1Y', now);
  if (!quote || !bars || !day || !year) return null;

  const dayHigh = Math.max(...day.map((b) => b.h));
  const dayLow = Math.min(...day.map((b) => b.l));
  const prevClose = quote.price / (1 + quote.changePct24h / 100);
  return buildSymbolView({ quote, dayHigh, dayLow, dayVolume: day.reduce((sum, b) => sum + b.v, 0), prevClose }, range, bars, year);
}
