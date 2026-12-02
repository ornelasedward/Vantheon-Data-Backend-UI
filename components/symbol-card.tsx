'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { PriceChart } from '@/components/price-chart';
import { money } from '@/lib/format';
import { useLiveQuote } from '@/lib/live/use-live-quote';
import { OPENED_FROM_CHAT_KEY } from '@/lib/symbol-screen';
import { formatStat, type SymbolView } from '@/lib/symbol-view';

// onOpen: called before the card opens the symbol screen (the chat saves its scroll position).
export function SymbolCard({ view, onOpen }: { view: SymbolView; onOpen?: () => void }) {
  const { quote, liveBar, status, stale } = useLiveQuote(view);
  const router = useRouter();
  const up = quote.changePct24h >= 0;
  const href = `/s/${quote.symbol}`;

  function opening() {
    sessionStorage.setItem(OPENED_FROM_CHAT_KEY, '1');
    onOpen?.();
  }

  // A tap anywhere on the card opens the screen, except on its own controls (range tabs, Retry, Open).
  function openFromCard(e: React.MouseEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest('button, a')) return;
    opening();
    router.push(href);
  }

  return (
    <div onClick={openFromCard} className="mt-2 cursor-pointer rounded-xl border border-line bg-panel p-3">
      <div className="flex items-baseline justify-between">
        <span className="flex items-center gap-2">
          <span className="font-semibold">{quote.symbol}</span>
          {status === 'live' && (
            <span aria-label="Live" className="flex items-center gap-1 text-xs text-up">
              <span className="h-1.5 w-1.5 rounded-full bg-up" />
              Live
            </span>
          )}
        </span>
        <span className="flex items-baseline gap-2">
          <span className="text-xs text-muted">{quote.name}</span>
          <Link
            href={href}
            onClick={opening}
            aria-label={`Open ${quote.symbol}`}
            className="rounded-full border border-line px-3 py-1 text-xs font-medium text-accent"
          >
            Open
          </Link>
        </span>
      </div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-xl font-semibold">{money(quote.price)}</span>
        <span className={up ? 'text-up' : 'text-down'}>
          {up ? '▲' : '▼'} {Math.abs(quote.changePct24h).toFixed(2)}%
        </span>
      </div>
      <PriceChart symbol={quote.symbol} range={view.range} bars={view.bars} prevClose={view.prevClose} liveBar={liveBar} />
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
        {(status === 'closed' || quote.marketOpen === false) && <span>Market closed</span>}
        {(stale || status === 'stale') && <span className="rounded-full border border-down px-2 text-down">Stale</span>}
      </div>
    </div>
  );
}
