import { API_BASE } from '../api-config';
import { HubEnvelope } from './envelope';

type Listener = (e: HubEnvelope) => void;

export interface MarketHub {
  // Ref-counted per symbol: the first callback sends subscribe, the last one's unsubscribe sends unsubscribe.
  subscribe(symbol: string, cb: Listener): () => void;
  // Fired after every re-open (not the first), once subscriptions are resent, so screens refetch REST.
  onReconnect(cb: () => void): () => void;
}

const MAX_BACKOFF_MS = 30_000;

// Full jitter, like backoffMs in lib/api/client.ts, capped at 30 s: random in [0, min(30 s, 1 s · 2^attempt)).
export function reconnectDelayMs(attempt: number, random = Math.random): number {
  return random() * Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
}

// One socket to /hubs/market for the whole page; reconnects with backoff and resubscribes.
export function createMarketHub(opts: { url: string; WebSocket?: typeof WebSocket; random?: () => number }): MarketHub {
  const WS = opts.WebSocket ?? WebSocket;
  const listeners = new Map<string, Set<Listener>>();
  const reconnectCbs = new Set<() => void>();
  // Last status per watched symbol: the server sends it only on subscribe, so a later listener gets it from here.
  const lastStatus = new Map<string, HubEnvelope>();
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let opened = false;

  const send = (action: 'subscribe' | 'unsubscribe', symbol: string) => {
    if (socket?.readyState === WS.OPEN) socket.send(JSON.stringify({ action, symbol }));
  };

  function connect() {
    retryTimer = null;
    const ws = new WS(opts.url);
    socket = ws;
    ws.onopen = () => {
      attempt = 0;
      for (const symbol of listeners.keys()) send('subscribe', symbol);
      if (opened) reconnectCbs.forEach((cb) => cb());
      opened = true;
    };
    ws.onmessage = (ev) => {
      let body: unknown;
      try {
        body = JSON.parse(String(ev.data));
      } catch {
        return console.warn('market hub: message is not JSON', ev.data);
      }
      const parsed = HubEnvelope.safeParse(body);
      if (!parsed.success) return console.warn('market hub: unexpected message', ev.data);
      const e = parsed.data;
      if (e.kind === 'error') return console.warn(`market hub: ${e.code}: ${e.message}`);
      if (e.kind === 'status' && listeners.has(e.symbol)) lastStatus.set(e.symbol, e);
      listeners.get(e.symbol)?.forEach((cb) => cb(e));
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      lastStatus.clear();
      retryTimer = setTimeout(connect, reconnectDelayMs(attempt++, opts.random));
    };
  }

  return {
    subscribe(symbol, cb) {
      let set = listeners.get(symbol);
      if (!set) {
        listeners.set(symbol, (set = new Set()));
        if (!socket && !retryTimer) connect();
        else send('subscribe', symbol);
      }
      set.add(cb);
      const status = lastStatus.get(symbol);
      if (status) cb(status);
      return () => {
        if (!set.delete(cb) || set.size || listeners.get(symbol) !== set) return;
        listeners.delete(symbol);
        lastStatus.delete(symbol);
        send('unsubscribe', symbol);
      };
    },
    onReconnect(cb) {
      reconnectCbs.add(cb);
      return () => reconnectCbs.delete(cb);
    },
  };
}

let hub: MarketHub | null = null;

// The page's hub, created on first use (browser only).
export function marketHub(): MarketHub {
  return (hub ??= createMarketHub({ url: `${API_BASE.replace(/^http/, 'ws')}/hubs/market` }));
}
