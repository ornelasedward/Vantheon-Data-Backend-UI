import type { Candle } from '@/lib/candles';
import type { HubEnvelope, LiveStatus, UnavailableReason } from '@/lib/live/envelope';
import { getQuote } from '@/lib/market';
import { isMarketOpen } from '../market-hours';
import type { AlpacaStream, StreamBar, StreamTrade } from '../providers/alpaca-stream';
import type { SymbolsService } from './symbols';

// Coalescing window per symbol: at most one quote and one bar envelope per window (4/s).
export const FLUSH_MS = 250;
// Market-hours gate and stale check run on this tick; a symbol is stale after STALE_MS without a trade.
export const TICK_MS = 15_000;
export const STALE_MS = 60_000;
// The forming bar is the 1D chart's 5-min bucket.
const BUCKET_MS = 5 * 60_000;

type Send = (e: HubEnvelope) => void;
type Logger = { warn(obj: object, msg: string): void };

type Entry = {
  watchers: Set<Send>;
  status: LiveStatus;
  reason?: UnavailableReason;
  prevClose: number | null;
  quote: Extract<HubEnvelope, { kind: 'quote' }> | null;
  bar: Candle | null;
  lastTradeAt: number;
  dirty: { quote: boolean; bar: boolean };
  flushTimer: ReturnType<typeof setTimeout> | null;
};

export type LiveService = ReturnType<typeof createLiveService>;

// One upstream feed fanned out to every watcher. Ref counts per symbol drive the stream's symbol set;
// every trade writes through to the snapshot cache, so REST (the source of truth) and pushes agree.
export function createLiveService(deps: {
  stream: AlpacaStream | null;
  symbols: SymbolsService;
  now: () => Date;
  maxSymbols: number;
  // Test feed: no market-hours gate.
  alwaysOpen: boolean;
  source: string;
  log?: Logger;
}) {
  const { stream, symbols, now } = deps;
  const entries = new Map<string, Entry>();
  let open = false;

  const at = () => now().toISOString();
  const marketOpen = () => deps.alwaysOpen || isMarketOpen(now());
  const statusOf = (symbol: string, e: Entry): HubEnvelope => ({ kind: 'status', symbol, status: e.status, reason: e.reason, asOf: at() });

  function broadcast(e: Entry, env: HubEnvelope) {
    e.watchers.forEach((send) => send(env));
  }

  function setStatus(symbol: string, e: Entry, status: LiveStatus, reason?: UnavailableReason) {
    if (e.status === status && e.reason === reason) return;
    e.status = status;
    e.reason = reason;
    broadcast(e, statusOf(symbol, e));
  }

  // Symbols the stream should carry: watched, not refused by Alpaca.
  const streamed = () => [...entries].filter(([, e]) => e.reason !== 'symbol-cap').map(([s]) => s);

  // The market-hours gate: closed -> no upstream connection at all.
  function updateUpstream() {
    if (!stream) return;
    open = marketOpen();
    stream.setSymbols(open ? streamed() : []);
  }

  // Status for a streamed symbol from the gate and the stream's state.
  function currentStatus(): { status: LiveStatus; reason?: UnavailableReason } {
    if (stream?.state === 'auth-failed') return { status: 'unavailable', reason: 'auth-failed' };
    if (!open) return { status: 'closed' };
    return { status: stream?.state === 'live' ? 'live' : 'reconnecting' };
  }

  function priceQuote(symbol: string, e: Entry, price: number, asOf: string): Extract<HubEnvelope, { kind: 'quote' }> {
    const changePct24h = e.prevClose === null ? null : (price / e.prevClose - 1) * 100;
    return { kind: 'quote', symbol, price, changePct24h, asOf, source: deps.source };
  }

  // Previous close from a REST snapshot; none (e.g. FAKEPACA, or a provider failure) leaves change null.
  async function loadSnapshot(symbol: string, e: Entry, refresh: boolean) {
    try {
      const snap = refresh ? await symbols.refreshSnapshot(symbol) : (await symbols.getSnapshot(symbol)).value;
      if (!snap || entries.get(symbol) !== e) return;
      e.prevClose = snap.quote.price / (1 + snap.quote.changePct24h / 100);
      e.quote = priceQuote(symbol, e, snap.quote.price, snap.quote.asOf);
      broadcast(e, e.quote);
    } catch (err) {
      deps.log?.warn({ symbol, err: (err as Error).message }, 'live: no snapshot for symbol');
    }
  }

  function flush(symbol: string, e: Entry) {
    e.flushTimer = null;
    if (e.dirty.quote && e.quote) broadcast(e, e.quote);
    if (e.dirty.bar && e.bar) broadcast(e, { kind: 'bar', symbol, range: '1D', bar: e.bar, source: deps.source });
    e.dirty = { quote: false, bar: false };
  }

  function schedule(symbol: string, e: Entry) {
    if (!e.flushTimer) e.flushTimer = setTimeout(() => flush(symbol, e), FLUSH_MS);
  }

  function onTrade(t: StreamTrade) {
    const e = entries.get(t.symbol);
    if (!e) return;
    e.lastTradeAt = now().getTime();
    e.quote = priceQuote(t.symbol, e, t.price, t.at);
    const bucket = Math.floor(Date.parse(t.at) / BUCKET_MS) * BUCKET_MS;
    if (!e.bar || bucket > e.bar.t) e.bar = { t: bucket, o: t.price, h: t.price, l: t.price, c: t.price, v: t.size };
    else if (bucket === e.bar.t) {
      e.bar = { ...e.bar, h: Math.max(e.bar.h, t.price), l: Math.min(e.bar.l, t.price), c: t.price, v: e.bar.v + t.size };
    }
    e.dirty = { quote: true, bar: true };
    if (e.status === 'stale') setStatus(t.symbol, e, 'live');
    if (e.prevClose !== null) {
      symbols.applyTrade(t.symbol, t, e.prevClose).catch((err: Error) =>
        deps.log?.warn({ symbol: t.symbol, err: err.message }, 'live: write-through failed'),
      );
    }
    schedule(t.symbol, e);
  }

  // Alpaca minute bars correct the trade-built bar: the bucket's true open and the minute's high/low.
  function onBar(b: StreamBar) {
    const e = entries.get(b.symbol);
    if (!e) return;
    const bucket = Math.floor(b.t / BUCKET_MS) * BUCKET_MS;
    if (!e.bar || bucket > e.bar.t) e.bar = { t: bucket, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
    else if (bucket === e.bar.t) {
      e.bar = { ...e.bar, o: b.t === bucket ? b.o : e.bar.o, h: Math.max(e.bar.h, b.h), l: Math.min(e.bar.l, b.l) };
    } else return;
    e.dirty.bar = true;
    schedule(b.symbol, e);
  }

  function tick() {
    updateUpstream();
    const t = now().getTime();
    for (const [symbol, e] of entries) {
      if (e.reason === 'symbol-cap') continue;
      if (!open) setStatus(symbol, e, 'closed');
      else if (stream?.state === 'live' && e.status === 'live' && t - e.lastTradeAt > STALE_MS) setStatus(symbol, e, 'stale');
    }
  }

  stream?.on('trade', onTrade);
  stream?.on('bar', onBar);
  stream?.on('state', (state) => {
    for (const [symbol, e] of entries) {
      if (e.reason === 'symbol-cap') continue;
      if (state === 'live' && open) {
        e.lastTradeAt = now().getTime();
        setStatus(symbol, e, 'live');
      } else if (state === 'reconnecting' && open) setStatus(symbol, e, 'reconnecting');
      else if (state === 'auth-failed') setStatus(symbol, e, 'unavailable', 'auth-failed');
    }
  });
  stream?.on('rejected', (rejected) => {
    for (const symbol of rejected) {
      const e = entries.get(symbol);
      if (e) setStatus(symbol, e, 'unavailable', 'symbol-cap');
    }
    updateUpstream();
  });
  // After a reconnect the REST snapshot is reread, so prices and the previous close start from the truth.
  stream?.on('resynced', () => {
    for (const [symbol, e] of entries) if (e.reason !== 'symbol-cap') void loadSnapshot(symbol, e, true);
  });
  const ticker = stream ? setInterval(tick, TICK_MS) : null;

  return {
    // Returns unwatch. The first watcher of a symbol subscribes upstream, the last one unsubscribes.
    watch(symbol: string, send: Send): () => void {
      const unavailable = (reason: UnavailableReason) => {
        send({ kind: 'status', symbol, status: 'unavailable', reason, asOf: at() });
        return () => {};
      };
      if (getQuote(symbol)?.assetClass === 'crypto') return unavailable('not-streamed');
      if (!stream) return unavailable('no-keys');

      let e = entries.get(symbol);
      if (!e) {
        if (streamed().length >= deps.maxSymbols) return unavailable('symbol-cap');
        open = marketOpen();
        e = {
          watchers: new Set([send]),
          ...currentStatus(),
          prevClose: null,
          quote: null,
          bar: null,
          lastTradeAt: now().getTime(),
          dirty: { quote: false, bar: false },
          flushTimer: null,
        };
        entries.set(symbol, e);
        send(statusOf(symbol, e));
        void loadSnapshot(symbol, e, false);
        updateUpstream();
      } else {
        e.watchers.add(send);
        send(statusOf(symbol, e));
        if (e.quote) send(e.quote);
      }

      const entry = e;
      return () => {
        if (!entry.watchers.delete(send) || entry.watchers.size || entries.get(symbol) !== entry) return;
        if (entry.flushTimer) clearTimeout(entry.flushTimer);
        entries.delete(symbol);
        updateUpstream();
      };
    },
    close() {
      if (ticker) clearInterval(ticker);
      for (const e of entries.values()) if (e.flushTimer) clearTimeout(e.flushTimer);
      entries.clear();
      stream?.close();
    },
  };
}
