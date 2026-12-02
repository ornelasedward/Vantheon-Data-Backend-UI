'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { LogoMark } from '@/components/logo-mark';
import { PriceChart } from '@/components/price-chart';
import { Watchlist } from '@/components/watchlist';
import { apiGet } from '@/lib/api/client';
import { money } from '@/lib/format';
import { hostBridge } from '@/lib/host-bridge';
import { useLiveQuote } from '@/lib/live/use-live-quote';
import { CHAT_ID, CHAT_SCROLL_KEY, liveSeries, OPENED_FROM_CHAT_KEY, SYMBOL_PATTERN, todayChange } from '@/lib/symbol-screen';
import { formatStat, type SymbolView } from '@/lib/symbol-view';

// The LIVE chart starts from this many of the latest 1D closes, then adds hub ticks.
const LIVE_SEED = 12;

type Load = { status: 'loading' } | { status: 'unknown' } | { status: 'error' } | { status: 'ready'; view: SymbolView };

function Skeleton() {
  return (
    <div aria-busy aria-label="Loading" className="space-y-4">
      <div className="h-6 w-32 animate-pulse rounded bg-panel" />
      <div className="h-10 w-48 animate-pulse rounded bg-panel" />
      <div className="h-48 animate-pulse rounded-xl bg-panel" />
      <div className="h-24 animate-pulse rounded-xl bg-panel" />
    </div>
  );
}

// Price, today's move, chart, stats and summary for one loaded view, with the live overlay.
function Detail({ view }: { view: SymbolView }) {
  const { quote, liveBar, status, stale } = useLiveQuote(view);
  const [ticks, setTicks] = useState<{ price: number; asOf: string }[]>([]);
  const live = status === 'live';

  // Each hub quote while streaming becomes one LIVE point; held in memory only.
  useEffect(() => {
    if (!live) return;
    setTicks((t) => (t.at(-1)?.asOf === quote.asOf ? t : [...t, { price: quote.price, asOf: quote.asOf }]));
  }, [live, quote.price, quote.asOf]);

  // prevClose is set on every view the API builds; older stored views fall back to the 24h change.
  const prevClose = view.prevClose ?? quote.price / (1 + quote.changePct24h / 100);
  const change = todayChange(quote.price, prevClose);
  const up = change.abs >= 0;
  const seed = view.bars.slice(-LIVE_SEED).map((b) => b.c);

  return (
    <div>
      <div className="flex items-baseline gap-2">
        <h1 className="text-2xl font-semibold">{quote.symbol}</h1>
        <span className="text-sm text-muted">{quote.name}</span>
        {live && (
          <span aria-label="Live" className="ml-auto flex items-center gap-1 text-xs text-up">
            <span className="h-1.5 w-1.5 rounded-full bg-up" />
            Live
          </span>
        )}
      </div>
      <p className="mt-2 text-4xl font-semibold tracking-tight">{money(quote.price)}</p>
      <p className={`mt-1 text-sm font-medium ${up ? 'text-up' : 'text-down'}`}>
        {up ? '+' : '−'}
        {money(Math.abs(change.abs))} ({up ? '+' : '−'}
        {Math.abs(change.pct).toFixed(2)}%) <span className="text-muted">Today</span>
      </p>
      <PriceChart
        symbol={quote.symbol}
        range="1D"
        bars={view.bars}
        prevClose={prevClose}
        liveBar={liveBar}
        variant="full"
        live={live ? liveSeries(seed, ticks) : undefined}
        liveDot={live}
      />
      <h2 className="mt-6 text-lg font-semibold">Key stats</h2>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
        {view.stats.map((s) => (
          <div key={s.label} className="border-b border-line pb-2">
            <dt className="text-xs text-muted">{s.label}</dt>
            <dd className="font-medium">{formatStat(s)}</dd>
          </div>
        ))}
      </dl>
      <h2 className="mt-6 text-lg font-semibold">Summary</h2>
      <p className="mt-2 text-sm">{view.summary.text}</p>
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

// Loads one symbol's 1D view; unknown symbols and failures get their own states.
function SymbolSection({ symbol, onBack }: { symbol: string; onBack: () => void }) {
  const valid = SYMBOL_PATTERN.test(symbol);
  const [state, setState] = useState<Load>(valid ? { status: 'loading' } : { status: 'unknown' });

  const load = useCallback(
    (signal?: AbortSignal) => {
      setState({ status: 'loading' });
      apiGet<SymbolView>(`/api/symbols/${symbol}?range=1D`, { signal }).then(({ data, status }) => {
        if (signal?.aborted) return;
        if (data) setState({ status: 'ready', view: data });
        else setState({ status: status === 404 || status === 400 ? 'unknown' : 'error' });
      });
    },
    [symbol],
  );

  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [valid, load]);

  if (state.status === 'loading') return <Skeleton />;
  if (state.status === 'unknown')
    return (
      <div className="py-8">
        <p>We don&apos;t have data for {symbol}.</p>
        <button onClick={onBack} className="mt-3 rounded-full border border-line px-4 py-2 text-sm">
          Back to chat
        </button>
      </div>
    );
  if (state.status === 'error')
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-down">
        Couldn&apos;t load {symbol}
        <button onClick={() => load()} className="rounded-full border border-line px-3 py-2 text-ink">
          Retry
        </button>
      </div>
    );
  return <Detail view={state.view} />;
}

// The full symbol screen at /s/[symbol]: a sheet over the chat (intercepted route) or a page (direct load).
export function SymbolScreen({ symbol: initial, mode }: { symbol: string; mode: 'sheet' | 'page' }) {
  const router = useRouter();
  const [symbol, setSymbol] = useState(initial);
  const backRef = useRef<HTMLButtonElement>(null);

  // As a sheet: focus moves into it and the chat underneath leaves the tab order and the accessibility
  // tree; on close the chat comes back and focus returns to the control that opened the sheet.
  useEffect(() => {
    if (mode !== 'sheet') return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const chat = document.getElementById(CHAT_ID);
    backRef.current?.focus();
    chat?.setAttribute('inert', '');
    return () => {
      chat?.removeAttribute('inert');
      opener?.focus({ preventScroll: true });
    };
  }, [mode]);

  // Native host first; then back through history to the chat that opened us; else to the chat.
  function back() {
    const bridge = hostBridge();
    if (bridge.available) return bridge.send({ type: 'collapse' });
    // Under a sheet the chat never unmounted, so its scroll is already where it was.
    if (mode === 'sheet') sessionStorage.removeItem(CHAT_SCROLL_KEY);
    if (sessionStorage.getItem(OPENED_FROM_CHAT_KEY)) {
      sessionStorage.removeItem(OPENED_FROM_CHAT_KEY);
      router.back();
    } else {
      router.push('/');
    }
  }

  // Switches in place: the URL stays shareable, and back still returns to the chat, not through each symbol.
  function pick(next: string) {
    setSymbol(next);
    window.history.replaceState(null, '', `/s/${next}`);
  }

  return (
    <div className="mx-auto w-full max-w-md px-4 pb-10 md:max-w-5xl">
      <header className="sticky top-0 z-10 flex items-center justify-between bg-surface py-3">
        <button ref={backRef} onClick={back} aria-label="Back to chat" className="-ml-2 flex items-center gap-1 rounded-full px-2 py-2 text-sm font-medium">
          <span aria-hidden className="text-xl leading-none">
            ‹
          </span>
          Chat
        </button>
        <LogoMark className="size-5 text-accent" />
      </header>
      <div className="md:grid md:grid-cols-[1fr_20rem] md:gap-10">
        <SymbolSection key={symbol} symbol={symbol} onBack={back} />
        <Watchlist current={symbol} onPick={pick} />
      </div>
    </div>
  );
}
