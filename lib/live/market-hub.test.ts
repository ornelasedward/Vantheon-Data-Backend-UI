import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubEnvelope } from './envelope';
import { createMarketHub, reconnectDelayMs } from './market-hub';

// A browser-WebSocket stand-in: records instances and sent frames; the test opens, closes and pushes.
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  push(e: HubEnvelope) {
    this.onmessage?.({ data: JSON.stringify(e) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const URL = 'ws://localhost:4000/hubs/market';
const hub = (random = () => 0.5) => createMarketHub({ url: URL, WebSocket: FakeSocket as unknown as typeof WebSocket, random });
const quote = (price: number): HubEnvelope => ({ kind: 'quote', symbol: 'AAPL', price, changePct24h: 1, asOf: '2026-12-01T15:00:00.000Z', source: 'alpaca-iex' });

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('market hub client', () => {
  it('two subscribers to AAPL share one socket and one subscribe, and both receive', () => {
    const h = hub();
    const a: HubEnvelope[] = [];
    const b: HubEnvelope[] = [];
    h.subscribe('AAPL', (e) => a.push(e));
    h.subscribe('AAPL', (e) => b.push(e));
    expect(FakeSocket.instances).toHaveLength(1);
    const ws = FakeSocket.instances[0];
    expect(ws.url).toBe(URL);
    ws.open();
    expect(ws.sent).toEqual([{ action: 'subscribe', symbol: 'AAPL' }]);
    ws.push(quote(241));
    expect([a.length, b.length]).toEqual([1, 1]);
  });

  it('a later subscriber to a watched symbol gets its last status at once (the server only sends it on subscribe)', () => {
    const h = hub();
    const offA = h.subscribe('AAPL', () => {});
    const ws = FakeSocket.instances[0];
    ws.open();
    const live: HubEnvelope = { kind: 'status', symbol: 'AAPL', status: 'live', asOf: '2026-12-01T15:00:00.000Z' };
    ws.push(live);
    const b: HubEnvelope[] = [];
    h.subscribe('AAPL', (e) => b.push(e));
    expect(b).toEqual([live]);
    expect(ws.sent).toEqual([{ action: 'subscribe', symbol: 'AAPL' }]);

    // Forgotten after the socket drops (the server resends it on resubscribe)...
    ws.drop();
    const c: HubEnvelope[] = [];
    h.subscribe('AAPL', (e) => c.push(e));
    expect(c).toEqual([]);
    offA();

    // ...and once nobody watches the symbol.
    const h2 = hub();
    const off = h2.subscribe('NVDA', () => {});
    const ws2 = FakeSocket.instances.at(-1)!;
    ws2.open();
    ws2.push({ ...live, symbol: 'NVDA' });
    off();
    const d: HubEnvelope[] = [];
    h2.subscribe('NVDA', (e) => d.push(e));
    expect(d).toEqual([]);
  });

  it('only the last unsubscribe sends unsubscribe', () => {
    const h = hub();
    const offA = h.subscribe('AAPL', () => {});
    const offB = h.subscribe('AAPL', () => {});
    const ws = FakeSocket.instances[0];
    ws.open();
    offA();
    expect(ws.sent).toHaveLength(1);
    offB();
    expect(ws.sent.at(-1)).toEqual({ action: 'unsubscribe', symbol: 'AAPL' });
    // A later subscribe reuses the open socket.
    h.subscribe('NVDA', () => {});
    expect(FakeSocket.instances).toHaveLength(1);
    expect(ws.sent.at(-1)).toEqual({ action: 'subscribe', symbol: 'NVDA' });
  });

  it('on close reconnects after a jittered delay, resubscribes, then fires onReconnect', () => {
    const h = hub(() => 0.5);
    const got: HubEnvelope[] = [];
    h.subscribe('AAPL', (e) => got.push(e));
    const reconnects = vi.fn();
    h.onReconnect(reconnects);
    FakeSocket.instances[0].open();
    expect(reconnects).not.toHaveBeenCalled();

    FakeSocket.instances[0].drop();
    vi.advanceTimersByTime(499); // 0.5 · min(30 s, 1 s · 2^0)
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    const next = FakeSocket.instances[1];
    next.open();
    expect(next.sent).toEqual([{ action: 'subscribe', symbol: 'AAPL' }]);
    expect(reconnects).toHaveBeenCalledTimes(1);
    next.push(quote(242));
    expect(got).toHaveLength(1);
  });

  it('backs off exponentially with full jitter, capped at 30 s', () => {
    expect([0, 1, 2, 5, 10].map((n) => reconnectDelayMs(n, () => 1))).toEqual([1000, 2000, 4000, 30_000, 30_000]);
    expect(reconnectDelayMs(3, () => 0)).toBe(0);
  });

  it('ignores envelopes for symbols nobody watches and warns on error envelopes', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = hub();
    const got: HubEnvelope[] = [];
    h.subscribe('NVDA', (e) => got.push(e));
    const ws = FakeSocket.instances[0];
    ws.open();
    ws.push(quote(1));
    ws.push({ kind: 'error', code: 'TOO_MANY_SYMBOLS', message: 'at most 10 symbols per connection' });
    expect(got).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith('market hub: TOO_MANY_SYMBOLS: at most 10 symbols per connection');
    warn.mockRestore();
  });
});
