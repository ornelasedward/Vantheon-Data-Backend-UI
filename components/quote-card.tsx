import type { Quote } from '@/lib/market';

export const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export function QuoteCard({ quote }: { quote: Quote }) {
  const up = quote.changePct24h >= 0;
  return (
    <div className="mt-2 rounded-xl border border-line bg-panel p-3">
      <div className="flex items-baseline justify-between">
        <span className="font-semibold">{quote.symbol}</span>
        <span className="text-xs text-muted">{quote.name}</span>
      </div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-xl font-semibold">{money(quote.price)}</span>
        <span className={up ? 'text-up' : 'text-down'}>
          {up ? '▲' : '▼'} {Math.abs(quote.changePct24h).toFixed(2)}%
        </span>
      </div>
      <div className="mt-1 text-xs text-muted">
        {quote.source} · {new Date(quote.asOf).toLocaleTimeString()}
      </div>
    </div>
  );
}
