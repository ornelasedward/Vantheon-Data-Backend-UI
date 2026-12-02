import { afterEach, describe, expect, it, vi } from 'vitest';
import { HubEnvelope } from '@/lib/live/envelope';
import { MemoryCacheStore } from '../cache/store';
import { fakeAlpacaStream, TIMERS, waitFor, type FakeAlpacaStream } from '../providers/__fixtures__/alpaca/fake-stream';
import { createAlpacaStream } from '../providers/alpaca-stream';
import { fixtureProvider, type MarketProvider } from '../providers/fixture';
import { createLiveService, type LiveService } from './live';
import { createSymbolsService } from './symbols';

const OPEN = '2026-12-01T15:00:00Z'; // Tue 10:00 New York

let fake: FakeAlpacaStream | undefined;
let live: LiveService | undefined;

afterEach(async () => {
  live?.close();
  live = undefined;
  vi.useRealTimers();
  await fake?.close();
  fake = undefined;
});

// Fixture snapshots whose 24h change can be switched; counts snapshot reads.
function switchable() {
  const p = { changePct: null as number | null, snapshots: 0 };
  const provider: MarketProvider = {
    name: 'fixture',
    async getSnapshot(symbol) {
      p.snapshots++;
      const snap = await fixtureProvider.getSnapshot(symbol);
      return snap && p.changePct !== null ? { ...snap, quote: { ...snap.quote, changePct24h: p.changePct } } : snap;
    },
    getBars: fixtureProvider.getBars,
  };
  return { p, provider };
}

// Live service over a real stream client pointed at the fake Alpaca server. Timers and Date are faked.
async function rig(opts: { at?: string; maxSymbols?: number; noStream?: boolean } = {}) {
  vi.useFakeTimers({ toFake: [...TIMERS.toFake] });
  vi.setSystemTime(new Date(opts.at ?? OPEN));
  const f = (fake = await fakeAlpacaStream());
  const { p, provider } = switchable();
  const stream = opts.noStream ? null : createAlpacaStream({ url: f.url, keyId: 'k', secretKey: 's', random: () => 0 });
  const symbols = createSymbolsService(provider, new MemoryCacheStore(), () => new Date());
  live = createLiveService({ stream, symbols, now: () => new Date(), maxSymbols: opts.maxSymbols ?? 30, alwaysOpen: false, source: 'alpaca-iex' });
  return { fake: f, live, p, symbols, stream };
}

// A watcher that records every envelope (each must pass the shared schema) with its fake-clock time.
function watcher() {
  const got: { at: number; e: HubEnvelope }[] = [];
  const send = (e: HubEnvelope) => got.push({ at: Date.now(), e: HubEnvelope.parse(e) });
  const of = <K extends HubEnvelope['kind']>(kind: K) =>
    got.filter((g) => g.e.kind === kind).map((g) => g.e as Extract<HubEnvelope, { kind: K }>);
  return { got, send, of, lastStatus: () => of('status').at(-1) };
}

describe('live service', () => {
  it('ref-counts: two watchers -> one subscribe; the last unwatch unsubscribes; empty closes after 10 s', async () => {
    const { fake, live } = await rig();
    const a = watcher();
    const b = watcher();
    const unA = live.watch('AAPL', a.send);
    const unB = live.watch('AAPL', b.send);
    await waitFor(() => fake.messages.length === 1);
    expect(fake.messages).toEqual([{ action: 'subscribe', trades: ['AAPL'], bars: ['AAPL'] }]);
    await waitFor(() => a.lastStatus()?.status === 'live' && b.lastStatus()?.status === 'live');
    unA();
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.messages).toHaveLength(1);
    unB();
    await waitFor(() => fake.messages.length === 2);
    expect(fake.messages[1]).toEqual({ action: 'unsubscribe', trades: ['AAPL'], bars: ['AAPL'] });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fake.connections).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitFor(() => fake.connections === 0);
  });

  it('31 distinct symbols -> the 31st is unavailable symbol-cap and the upstream set stays 30', async () => {
    const { fake, live } = await rig();
    const symbols = Array.from({ length: 31 }, (_, i) => `S${String(i).padStart(2, '0')}`);
    const watchers = symbols.map((s) => {
      const w = watcher();
      live.watch(s, w.send);
      return w;
    });
    await waitFor(() => fake.subs.trades.size === 30);
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.subs.trades.size).toBe(30);
    expect(fake.subs.trades.has('S30')).toBe(false);
    expect(watchers[30].of('status')).toEqual([{ kind: 'status', symbol: 'S30', status: 'unavailable', reason: 'symbol-cap', asOf: new Date(OPEN).toISOString() }]);
  });

  it('a 405 from Alpaca marks the refused symbol unavailable symbol-cap', async () => {
    const { fake, live } = await rig();
    live.watch('AAPL', watcher().send);
    await waitFor(() => fake.subs.trades.has('AAPL'));
    fake.rejectNextSubscribe();
    const w = watcher();
    live.watch('NVDA', w.send);
    await waitFor(() => w.lastStatus()?.reason === 'symbol-cap');
    expect(w.lastStatus()?.status).toBe('unavailable');
  });

  it('market closed (Sat 12:00 NY) -> no connection and watchers get closed; Mon 09:30 -> connects', async () => {
    const { fake, live } = await rig({ at: '2026-12-05T17:00:00Z' });
    const w = watcher();
    live.watch('AAPL', w.send);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.handshakes).toHaveLength(0);
    expect(w.lastStatus()?.status).toBe('closed');
    vi.setSystemTime(new Date('2026-12-07T14:29:59Z'));
    await vi.advanceTimersByTimeAsync(15_000); // next tick at 09:30:14 NY
    await waitFor(() => fake.subs.trades.has('AAPL'));
    expect(fake.handshakes).toHaveLength(1);
    await waitFor(() => w.lastStatus()?.status === 'live');
  });

  it('goes stale after more than 60 s without a trade during hours, and live again on the next trade', async () => {
    const { fake, live } = await rig();
    const w = watcher();
    live.watch('AAPL', w.send);
    await waitFor(() => w.lastStatus()?.status === 'live');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.lastStatus()?.status).toBe('live');
    await vi.advanceTimersByTimeAsync(15_000); // the 15 s tick after 60 s
    expect(w.lastStatus()?.status).toBe('stale');
    fake.trade('AAPL', 242, new Date().toISOString());
    await waitFor(() => w.lastStatus()?.status === 'live');
  });

  it('after a reconnect rereads the REST snapshot, and the next quote uses the new previous close', async () => {
    const { fake, live, p } = await rig();
    const w = watcher();
    live.watch('AAPL', w.send);
    await waitFor(() => fake.subs.trades.has('AAPL') && w.of('quote').length === 1);
    expect(p.snapshots).toBe(1);
    // Fixture AAPL: 241.12 at +0.84%. New snapshot: same price at +10%.
    p.changePct = 10;
    fake.drop();
    await waitFor(() => w.lastStatus()?.status === 'reconnecting');
    await vi.advanceTimersByTimeAsync(0);
    await waitFor(() => p.snapshots === 2 && w.of('quote').length === 2);
    fake.trade('AAPL', 241.12 * 1.1, new Date().toISOString());
    await waitFor(() => fake.connections === 1);
    await vi.advanceTimersByTimeAsync(250);
    await waitFor(() => w.of('quote').length === 3);
    expect(w.of('quote')[2].changePct24h).toBeCloseTo(21, 6); // 1.1 · 1.1 - 1
  });

  it('BTC -> unavailable not-streamed, nothing upstream', async () => {
    const { fake, live } = await rig();
    const w = watcher();
    live.watch('BTC', w.send);
    await vi.advanceTimersByTimeAsync(1000);
    expect(w.of('status')).toEqual([{ kind: 'status', symbol: 'BTC', status: 'unavailable', reason: 'not-streamed', asOf: new Date(OPEN).toISOString() }]);
    expect(fake.handshakes).toHaveLength(0);
  });

  it('no stream (no keys) -> unavailable no-keys', async () => {
    const { live } = await rig({ noStream: true });
    const w = watcher();
    live.watch('AAPL', w.send);
    expect(w.lastStatus()).toMatchObject({ status: 'unavailable', reason: 'no-keys' });
  });

  it('coalesces 50 trades in 1 s to at most 4 quotes in any 1 s window; the last quote is the last trade', async () => {
    const { fake, live, stream } = await rig();
    let received = 0;
    stream!.on('trade', () => received++);
    const w = watcher();
    live.watch('NVDA', w.send);
    await waitFor(() => fake.subs.trades.has('NVDA') && w.of('quote').length === 1);
    const start = w.got.length;
    let price = 0;
    for (let i = 0; i < 50; i++) {
      price = 180 + i / 10;
      fake.trade('NVDA', price, new Date().toISOString());
      await waitFor(() => received === i + 1);
      await vi.advanceTimersByTimeAsync(20);
    }
    await vi.advanceTimersByTimeAsync(250);
    const times = w.got.slice(start).filter((g) => g.e.kind === 'quote').map((g) => g.at);
    for (let i = 0; i + 4 < times.length; i++) expect(times[i + 4] - times[i]).toBeGreaterThanOrEqual(1000);
    expect(times.length).toBeGreaterThan(0);
    expect(w.of('quote').at(-1)?.price).toBe(price);
    // The forming 5-min bar is pushed too, coalesced the same way.
    const bars = w.of('bar');
    expect(bars.at(-1)?.bar.c).toBe(price);
    expect(bars.at(-1)?.bar.t).toBe(Date.parse(OPEN));
  });
});
