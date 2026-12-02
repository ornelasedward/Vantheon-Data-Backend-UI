import { PriceChart } from '@/components/price-chart';
import { money } from '@/lib/format';
import { formatStat, type SymbolView } from '@/lib/symbol-view';

export function SymbolCard({ view }: { view: SymbolView }) {
  const { quote } = view;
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
      <PriceChart symbol={quote.symbol} range={view.range} bars={view.bars} prevClose={view.prevClose} />
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
        {view.stats.map((s) => (
          <div key={s.label}>
            <dt className="text-xs text-muted">{s.label}</dt>
            <dd className="font-medium">{formatStat(s)}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-sm">{view.summary.text}</p>
      <div className="mt-2 flex items-center gap-2 text-xs text-muted">
        <span>
          {quote.source} · {new Date(quote.asOf).toLocaleTimeString()}
        </span>
        {quote.marketOpen === false && <span>Market closed</span>}
        {view.stale && <span className="rounded-full border border-down px-2 text-down">Stale</span>}
      </div>
    </div>
  );
}
