import { z } from 'zod';
import { Candle, getCandles, Range } from './candles';
import { getQuote, Quote } from './market';
import { money } from '@/components/quote-card';

export const Stat = z.object({ label: z.string(), value: z.union([z.number(), z.string()]), unit: z.string().optional() });
export type Stat = z.infer<typeof Stat>;

export const SymbolView = z.object({
  quote: Quote,
  range: Range,
  bars: z.array(Candle),
  stats: z.array(Stat),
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

export function getSymbolView(symbol: string, range: Range = '1M', now: Date = new Date()): SymbolView | null {
  const quote = getQuote(symbol, now);
  const bars = getCandles(symbol, range, now);
  const day = getCandles(symbol, '1D', now);
  const year = getCandles(symbol, '1Y', now);
  if (!quote || !bars || !day || !year) return null;

  const dayHigh = Math.max(...day.map((b) => b.h));
  const dayLow = Math.min(...day.map((b) => b.l));
  // Include today's bars so the 52w range always contains the day range.
  const stats: Stat[] = [
    { label: 'Day high', value: dayHigh, unit: 'USD' },
    { label: 'Day low', value: dayLow, unit: 'USD' },
    { label: '24h volume', value: day.reduce((sum, b) => sum + b.v, 0) },
    { label: '52w high', value: Math.max(dayHigh, ...year.map((b) => b.h)), unit: 'USD' },
    { label: '52w low', value: Math.min(dayLow, ...year.map((b) => b.l)), unit: 'USD' },
  ];

  return SymbolView.parse({
    quote,
    range,
    bars,
    stats,
    summary: { text: summarize(quote, stats), asOf: quote.asOf, model: 'template' },
    stale: false,
  });
}
