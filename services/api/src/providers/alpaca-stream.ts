import { z } from 'zod';
import { WebSocket as WsWebSocket } from 'ws';
import type { Candle } from '@/lib/candles';

export type StreamState = 'connecting' | 'live' | 'reconnecting' | 'idle' | 'auth-failed';
export type StreamTrade = { symbol: string; price: number; size: number; at: string };
export type StreamBar = { symbol: string } & Candle;

type Events = {
  trade: StreamTrade;
  bar: StreamBar;
  state: StreamState;
  rejected: string[];
  resynced: void;
};

// The ONE upstream socket per process. setSymbols() is the desired set; the stream connects only while
// it is non-empty and diffs it into subscribe/unsubscribe actions for trades and minute bars.
export interface AlpacaStream {
  setSymbols(symbols: string[]): void;
  close(): void;
  readonly state: StreamState;
  on<E extends keyof Events>(event: E, cb: (payload: Events[E]) => void): void;
}

type Logger = { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };

// Alpaca stream messages, parsed at the boundary; anything else (quotes, statuses) is ignored.
const Message = z.discriminatedUnion('T', [
  z.object({ T: z.literal('success'), msg: z.string() }),
  z.object({ T: z.literal('error'), code: z.number(), msg: z.string() }),
  z.object({ T: z.literal('subscription'), trades: z.array(z.string()), bars: z.array(z.string()) }),
  z.object({ T: z.literal('t'), S: z.string(), p: z.number(), s: z.number(), t: z.string() }),
  z.object({ T: z.literal('b'), S: z.string(), o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number(), t: z.string() }),
]);

const IDLE_CLOSE_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 1000;
// After 406 (connection limit) wait at least this long: another process holds the one connection.
const CONNECTION_LIMIT_FLOOR_MS = 30_000;

export function createAlpacaStream(opts: {
  url: string;
  keyId: string;
  secretKey: string;
  WebSocket?: typeof WsWebSocket;
  random?: () => number;
  log?: Logger;
}): AlpacaStream {
  const WS = opts.WebSocket ?? WsWebSocket;
  const random = opts.random ?? Math.random;
  const listeners = new Map<keyof Events, ((payload: never) => void)[]>();
  const emit = <E extends keyof Events>(event: E, payload: Events[E]) =>
    (listeners.get(event) as ((payload: Events[E]) => void)[] | undefined)?.forEach((cb) => cb(payload));

  let desired = new Set<string>();
  // What the open socket is subscribed to (from Alpaca's acks), and the last batch we asked to add.
  let subscribed = new Set<string>();
  let lastAdded: string[] = [];
  let socket: WsWebSocket | null = null;
  let authed = false;
  let state: StreamState = 'idle';
  let attempt = 0;
  let floorMs = 0;
  let hadSession = false;
  let resyncPending = false;
  let connections = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  function setState(next: StreamState) {
    if (next === state) return;
    state = next;
    emit('state', next);
  }

  function send(msg: object) {
    socket?.send(JSON.stringify(msg));
  }

  // Diff the desired set against the socket's subscriptions: at most one unsubscribe and one subscribe.
  function sync() {
    const remove = [...subscribed].filter((s) => !desired.has(s));
    const add = [...desired].filter((s) => !subscribed.has(s));
    if (remove.length) {
      send({ action: 'unsubscribe', trades: remove, bars: remove });
      remove.forEach((s) => subscribed.delete(s));
    }
    if (add.length) {
      lastAdded = add;
      send({ action: 'subscribe', trades: add, bars: add });
      add.forEach((s) => subscribed.add(s));
    }
  }

  function connect() {
    retryTimer = null;
    setState(hadSession || attempt > 0 ? 'reconnecting' : 'connecting');
    connections++;
    opts.log?.info({ url: opts.url, connection: connections }, 'alpaca stream connecting');
    // Header auth; the keys never leave this process otherwise and are never logged.
    const ws = new WS(opts.url, { headers: { 'APCA-API-KEY-ID': opts.keyId, 'APCA-API-SECRET-KEY': opts.secretKey } });
    socket = ws;
    ws.on('message', (data) => {
      let items: unknown;
      try {
        items = JSON.parse(String(data));
      } catch {
        opts.log?.warn({ url: opts.url }, 'alpaca stream: message is not JSON');
        return;
      }
      for (const item of Array.isArray(items) ? items : [items]) {
        const parsed = Message.safeParse(item);
        if (parsed.success) handle(ws, parsed.data);
      }
    });
    ws.on('error', (err) => opts.log?.warn({ url: opts.url, err: err.message }, 'alpaca stream error'));
    ws.on('close', () => {
      if (socket !== ws) return;
      socket = null;
      authed = false;
      subscribed = new Set();
      if (state === 'auth-failed') return;
      scheduleReconnect();
    });
  }

  function handle(ws: WsWebSocket, m: z.infer<typeof Message>) {
    switch (m.T) {
      case 'success':
        if (m.msg !== 'authenticated') return;
        authed = true;
        attempt = 0;
        resyncPending = hadSession;
        hadSession = true;
        opts.log?.info({ url: opts.url }, 'alpaca stream authenticated');
        setState('live');
        sync();
        if (!desired.size) resyncPending = false;
        return;
      case 'subscription':
        subscribed = new Set(m.trades);
        if (resyncPending) {
          resyncPending = false;
          emit('resynced', undefined);
        }
        return;
      case 't':
        emit('trade', { symbol: m.S, price: m.p, size: m.s, at: new Date(m.t).toISOString() });
        return;
      case 'b':
        emit('bar', { symbol: m.S, t: Date.parse(m.t), o: m.o, h: m.h, l: m.l, c: m.c, v: m.v });
        return;
      case 'error':
        opts.log?.warn({ url: opts.url, code: m.code, msg: m.msg }, 'alpaca stream error message');
        if (m.code === 402) {
          // Wrong keys: no retry until restart.
          setState('auth-failed');
          ws.terminate();
        } else if (m.code === 405) {
          const rejected = lastAdded;
          rejected.forEach((s) => subscribed.delete(s));
          lastAdded = [];
          emit('rejected', rejected);
        } else if (m.code === 406) {
          floorMs = CONNECTION_LIMIT_FLOOR_MS;
          ws.terminate();
        } else if (m.code === 407) {
          ws.terminate();
        }
        return;
    }
  }

  // Full jitter: random in [0, min(30 s, 1 s · 2^n)), raised to the 406 floor once.
  function scheduleReconnect() {
    if (!desired.size) {
      setState('idle');
      return;
    }
    const delay = Math.max(floorMs, random() * Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt));
    floorMs = 0;
    attempt++;
    setState('reconnecting');
    retryTimer = setTimeout(connect, delay);
  }

  function closeSocket() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const ws = socket;
    socket = null;
    authed = false;
    subscribed = new Set();
    ws?.terminate();
    if (state !== 'auth-failed') setState('idle');
  }

  return {
    setSymbols(symbols) {
      desired = new Set(symbols);
      if (state === 'auth-failed') return;
      if (desired.size) {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = null;
        if (authed) sync();
        else if (!socket && !retryTimer) connect();
        return;
      }
      if (authed) sync();
      // Keep the socket a little while: a viewer coming straight back (or a React remount) reuses it.
      if ((socket || retryTimer) && !idleTimer) {
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (!desired.size) closeSocket();
        }, IDLE_CLOSE_MS);
      }
    },
    close() {
      desired = new Set();
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      closeSocket();
    },
    get state() {
      return state;
    },
    on(event, cb) {
      listeners.set(event, [...(listeners.get(event) ?? []), cb as (payload: never) => void]);
    },
  };
}
