'use client';

import { useEffect, useState } from 'react';
import { apiGet } from '../api/client';
import type { SymbolView } from '../symbol-view';
import { applyEnvelope, type LiveState } from './live-quote';
import { marketHub } from './market-hub';

// While the hub can't stream a symbol (no keys, over the cap, crypto) the card polls REST this often.
export const POLL_MS = 15_000;

type LiveQuote = LiveState & { stale: boolean };

// Live overlay on a card's view: subscribes on mount, unsubscribes on unmount. After every hub reconnect,
// and every 15 s while unavailable, the REST snapshot (the source of truth) replaces the quote.
export function useLiveQuote(view: SymbolView): LiveQuote {
  const symbol = view.quote.symbol;
  const [state, setState] = useState<LiveQuote>({ quote: view.quote, stale: view.stale });

  useEffect(() => {
    const controller = new AbortController();
    const hub = marketHub();
    const unsubscribe = hub.subscribe(symbol, (e) => setState((s) => ({ ...applyEnvelope(s, e), stale: s.stale })));
    const offReconnect = hub.onReconnect(() => refetch(symbol, controller.signal, setState));
    return () => {
      controller.abort();
      unsubscribe();
      offReconnect();
    };
  }, [symbol]);

  const unavailable = state.status === 'unavailable';
  useEffect(() => {
    if (!unavailable) return;
    const controller = new AbortController();
    const id = setInterval(() => refetch(symbol, controller.signal, setState), POLL_MS);
    return () => {
      controller.abort();
      clearInterval(id);
    };
  }, [symbol, unavailable]);

  return state;
}

// A failed read keeps the last values; the next poll or reconnect retries.
async function refetch(symbol: string, signal: AbortSignal, setState: (fn: (s: LiveQuote) => LiveQuote) => void) {
  const { data } = await apiGet<SymbolView>(`/api/symbols/${symbol}?range=1D`, { signal });
  if (data) setState((s) => ({ ...s, quote: data.quote, stale: data.stale }));
}
