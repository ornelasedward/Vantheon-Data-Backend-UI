'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiGet } from '@/lib/api/client';
import { money } from '@/lib/format';
import type { Watchlist as WatchlistData, WatchlistItem } from '@/lib/watchlist';

type State = { status: 'loading' } | { status: 'error' } | { status: 'ready'; list: WatchlistData };

function Sparkline({ points, up }: { points: number[]; up: boolean }) {
  const min = Math.min(...points);
  const span = Math.max(...points) - min || 1;
  const d = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${((i / (points.length - 1)) * 60).toFixed(1)},${(24 - ((p - min) / span) * 24).toFixed(1)}`)
    .join(' ');
  return (
    <svg viewBox="0 0 60 24" preserveAspectRatio="none" aria-hidden className={`h-6 w-16 ${up ? 'text-up' : 'text-down'}`}>
      <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Row({ item, current, onPick }: { item: WatchlistItem; current: boolean; onPick: (symbol: string) => void }) {
  const { quote, prevClose, sparkline } = item;
  const up = quote && prevClose ? quote.price >= prevClose : true;
  const pill = quote ? (up ? 'bg-up text-surface' : 'bg-down text-surface') : 'bg-line text-muted';
  return (
    <li>
      <button
        onClick={() => onPick(item.symbol)}
        aria-current={current || undefined}
        className={`flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left ${current ? 'bg-panel' : ''}`}
      >
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{item.symbol}</span>
          <span className="block truncate text-xs text-muted">{quote?.name ?? 'No data'}</span>
        </span>
        {quote && sparkline.length >= 2 && <Sparkline points={sparkline} up={up} />}
        <span className={`w-24 rounded-lg px-2 py-1 text-right text-sm font-medium ${pill}`}>{quote ? money(quote.price) : '—'}</span>
      </button>
    </li>
  );
}

// The default watchlist; tapping a row hands its symbol to onPick.
export function Watchlist({ current, onPick }: { current: string; onPick: (symbol: string) => void }) {
  const [state, setState] = useState<State>({ status: 'loading' });

  const load = useCallback((signal?: AbortSignal) => {
    setState({ status: 'loading' });
    apiGet<WatchlistData>('/api/watchlists/default', { signal }).then(({ data }) => {
      if (signal?.aborted) return;
      setState(data ? { status: 'ready', list: data } : { status: 'error' });
    });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  return (
    <section aria-label="Watchlist" className="mt-8 md:mt-0">
      <h2 className="text-lg font-semibold">{state.status === 'ready' ? state.list.name : 'Watchlist'}</h2>
      {state.status === 'loading' && (
        <ul aria-busy className="mt-2 space-y-2">
          {Array.from({ length: 5 }, (_, i) => (
            <li key={i} className="h-14 animate-pulse rounded-xl bg-panel" />
          ))}
        </ul>
      )}
      {state.status === 'error' && (
        <div className="mt-2 flex items-center gap-2 text-sm text-down">
          Couldn&apos;t load watchlist
          <button onClick={() => load()} className="rounded-full border border-line px-3 py-2 text-ink">
            Retry
          </button>
        </div>
      )}
      {state.status === 'ready' &&
        (state.list.items.length === 0 ? (
          <p className="mt-2 text-sm text-muted">No symbols in your watchlist</p>
        ) : (
          <ul className="-mx-3 mt-2">
            {state.list.items.map((item) => (
              <Row key={item.symbol} item={item} current={item.symbol === current} onPick={onPick} />
            ))}
          </ul>
        ))}
    </section>
  );
}
