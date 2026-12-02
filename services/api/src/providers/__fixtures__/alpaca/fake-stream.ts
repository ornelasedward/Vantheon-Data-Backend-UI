import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

type Msg = Record<string, unknown>;

// Fake Alpaca market-data stream: a ws server on port 0 speaking Alpaca's protocol (connected, header
// auth -> authenticated or error 402, subscription acks, t/b messages, errors 405/406/407).
// Records every handshake's headers and every client message. Used by the stream, live and hub tests
// and by scripts/live-evals.ts (offline).
export async function fakeAlpacaStream(opts: { keyId?: string; secretKey?: string; path?: string } = {}) {
  const keyId = opts.keyId ?? 'k';
  const secretKey = opts.secretKey ?? 's';
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}${opts.path ?? '/v2/iex'}`;

  const handshakes: Record<string, string | string[] | undefined>[] = [];
  const messages: Msg[] = [];
  const sockets = new Set<WebSocket>();
  const subs = { trades: new Set<string>(), bars: new Set<string>() };
  const next = { refuseConnection: false, rejectSubscribe: false };

  const send = (ws: WebSocket, ...items: Msg[]) => ws.send(JSON.stringify(items));
  const broadcast = (...items: Msg[]) => sockets.forEach((ws) => send(ws, ...items));
  const ack = (ws: WebSocket) =>
    send(ws, { T: 'subscription', trades: [...subs.trades], quotes: [], bars: [...subs.bars] });

  wss.on('connection', (ws, req) => {
    handshakes.push(req.headers);
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    send(ws, { T: 'success', msg: 'connected' });
    if (next.refuseConnection) {
      next.refuseConnection = false;
      send(ws, { T: 'error', code: 406, msg: 'connection limit exceeded' });
      ws.close();
      return;
    }
    if (req.headers['apca-api-key-id'] !== keyId || req.headers['apca-api-secret-key'] !== secretKey) {
      send(ws, { T: 'error', code: 402, msg: 'auth failed' });
      ws.close();
      return;
    }
    // A new connection starts with no subscriptions, as on Alpaca.
    subs.trades.clear();
    subs.bars.clear();
    send(ws, { T: 'success', msg: 'authenticated' });
    ws.on('message', (data) => {
      const m = JSON.parse(String(data)) as { action: string; trades?: string[]; bars?: string[] };
      messages.push(m);
      if (m.action === 'subscribe' && next.rejectSubscribe) {
        next.rejectSubscribe = false;
        send(ws, { T: 'error', code: 405, msg: 'symbol limit exceeded' });
        return;
      }
      for (const kind of ['trades', 'bars'] as const) {
        for (const s of m[kind] ?? []) (m.action === 'subscribe' ? subs[kind].add(s) : subs[kind].delete(s));
      }
      ack(ws);
    });
  });

  return {
    url,
    handshakes,
    messages,
    subs,
    get connections() {
      return sockets.size;
    },
    // Scripted market data, to every open socket.
    trade(symbol: string, price: number, at: string, size = 100) {
      broadcast({ T: 't', S: symbol, i: messages.length, x: 'V', p: price, s: size, t: at, c: ['@'], z: 'C' });
    },
    bar(symbol: string, b: { t: string; o: number; h: number; l: number; c: number; v: number }) {
      broadcast({ T: 'b', S: symbol, ...b, n: 1, vw: b.c });
    },
    // 406 on the next connection attempt; 405 on the next subscribe; 407 now (then close, as Alpaca does).
    refuseNextConnection() {
      next.refuseConnection = true;
    },
    rejectNextSubscribe() {
      next.rejectSubscribe = true;
    },
    slowClient() {
      broadcast({ T: 'error', code: 407, msg: 'slow client' });
      sockets.forEach((ws) => ws.close());
    },
    // Abrupt network loss on every open socket.
    drop() {
      sockets.forEach((ws) => ws.terminate());
    },
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((ws) => ws.terminate());
        wss.close(() => resolve());
      }),
  };
}

export type FakeAlpacaStream = Awaited<ReturnType<typeof fakeAlpacaStream>>;

// Waits for real socket I/O while timers are faked: polls on setImmediate (left real) up to `ms` wall time.
export async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const start = performance.now();
  while (!cond()) {
    if (performance.now() - start > ms) throw new Error('waitFor: timed out');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// Fake only the timers, so sockets (setImmediate, I/O) keep running.
export const TIMERS = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] } as const;
