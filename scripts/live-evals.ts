// Offline evals of the live layer: the real Alpaca stream client and live service against the fake Alpaca
// stream server, fixture/recorded REST, and a virtual clock. No keys, no network.
// Usage: npx tsx scripts/live-evals.ts [out.md]  (default factory/jobs/008-live-prices-on-the/evals.md)
import { writeFileSync } from 'node:fs';
import type { HubEnvelope } from '@/lib/live/envelope';
import { MemoryCacheStore } from '@/services/api/src/cache/store';
import { createAlpacaProvider } from '@/services/api/src/providers/alpaca';
import { createAlpacaStream } from '@/services/api/src/providers/alpaca-stream';
import { fakeAlpaca } from '@/services/api/src/providers/__fixtures__/alpaca/fake';
import { fakeAlpacaStream, waitFor } from '@/services/api/src/providers/__fixtures__/alpaca/fake-stream';
import { createFixtureProvider, type MarketProvider } from '@/services/api/src/providers/fixture';
import { createRouterProvider } from '@/services/api/src/providers/router';
import { createLiveService } from '@/services/api/src/services/live';
import { createSymbolsService } from '@/services/api/src/services/symbols';

const out = process.argv[2] ?? 'factory/jobs/008-live-prices-on-the/evals.md';

// Virtual clock: replaces the global timer functions (used by the stream and the live service) so minutes
// pass instantly. Sockets keep running on real I/O; `advance` lets them settle between timers.
type Timer = { at: number; fn: () => void; every?: number; unref(): Timer; ref(): Timer; hasRef(): boolean };
const clock = { t: 0 };
let timers: Timer[] = [];
function timer(fn: () => void, ms: number, every?: number): Timer {
  const t: Timer = { at: clock.t + Math.max(0, ms), fn, every, unref: () => t, ref: () => t, hasRef: () => true };
  timers.push(t);
  return t;
}
const clear = (t: unknown) => void (timers = timers.filter((x) => x !== t));
Object.assign(globalThis, {
  setTimeout: (fn: () => void, ms = 0) => timer(fn, ms),
  setInterval: (fn: () => void, ms: number) => timer(fn, ms, ms),
  clearTimeout: clear,
  clearInterval: clear,
});
// Like waitFor, but reports instead of throwing, so a case that never gets there shows its actual state.
async function settleUntil(cond: () => boolean, ms = 2000) {
  const start = performance.now();
  while (!cond() && performance.now() - start < ms) await new Promise((resolve) => setImmediate(resolve));
}
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};
async function advance(ms: number) {
  const end = clock.t + ms;
  for (;;) {
    await settle();
    const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    clock.t = Math.max(clock.t, due.at);
    if (due.every) due.at = clock.t + due.every;
    else clear(due);
    due.fn();
  }
  clock.t = end;
  await settle();
}
const iso = () => new Date(clock.t).toISOString();

// One rig per case: fake Alpaca stream server, the real stream client, symbols service and live service.
async function rig(at: string, opts: { keyId?: string; maxSymbols?: number; recorded?: boolean } = {}) {
  timers = [];
  clock.t = Date.parse(at);
  const now = () => new Date(clock.t);
  const fake = await fakeAlpacaStream();
  const stream = createAlpacaStream({ url: fake.url, keyId: opts.keyId ?? 'k', secretKey: 's', random: () => 0 });
  let received = 0;
  stream.on('trade', () => received++);
  const snapshots = { calls: 0 };
  const base: MarketProvider = opts.recorded
    ? createRouterProvider(createAlpacaProvider({ keyId: 'k', secretKey: 's', fetch: fakeAlpaca().fetch, now }))
    : createFixtureProvider(now);
  const provider: MarketProvider = { ...base, getSnapshot: (s) => (snapshots.calls++, base.getSnapshot(s)) };
  const symbols = createSymbolsService(provider, new MemoryCacheStore(() => clock.t), now);
  const live = createLiveService({ stream, symbols, now, maxSymbols: opts.maxSymbols ?? 30, alwaysOpen: false, source: 'alpaca-iex' });
  const watch = (symbol: string) => {
    const got: { at: number; e: HubEnvelope }[] = [];
    live.watch(symbol, (e) => got.push({ at: clock.t, e }));
    const quotes = () => got.filter((g) => g.e.kind === 'quote');
    const status = () => {
      const s = got.filter((g) => g.e.kind === 'status').at(-1)?.e;
      return s?.kind === 'status' ? `${s.status}${s.reason ? ` ${s.reason}` : ''}` : 'none';
    };
    return { got, quotes, status };
  };
  // Sends one trade and waits until the stream client has it.
  const trade = async (symbol: string, price: number) => {
    const before = received;
    fake.trade(symbol, price, iso());
    await waitFor(() => received > before);
  };
  const done = async () => {
    live.close();
    await fake.close();
  };
  return { fake, stream, live, symbols, snapshots, watch, trade, done };
}

// Most quotes seen in any 1 s window.
function maxPerSecond(times: number[]) {
  let max = 0;
  for (let i = 0; i < times.length; i++) max = Math.max(max, times.filter((t) => t >= times[i] && t < times[i] + 1000).length);
  return max;
}

const OPEN = '2026-12-01T15:00:00Z'; // Tue 10:00 New York

type Case = { name: string; expected: string; run: () => Promise<string> };

async function burst(rate: number, seconds: number) {
  const r = await rig(OPEN);
  const w = r.watch('NVDA');
  await waitFor(() => r.fake.subs.trades.has('NVDA') && w.quotes().length === 1);
  const start = w.got.length;
  let price = 0;
  for (let i = 0; i < rate * seconds; i++) {
    price = 180 + i / 100;
    await r.trade('NVDA', price);
    await advance(1000 / rate);
  }
  await advance(250);
  const quotes = w.got.slice(start).filter((g) => g.e.kind === 'quote');
  const last = quotes.at(-1)?.e;
  await r.done();
  return `${rate * seconds} trades -> ${quotes.length} quotes, max ${maxPerSecond(quotes.map((q) => q.at))}/s, last = last trade: ${last?.kind === 'quote' && last.price === price}`;
}

// Ticks run every 15 s from the start; the trade lands at +14 s, so ticks fall at quiet +1, +16, +31, +46, +61 s.
async function quiet(seconds: number) {
  const r = await rig(OPEN);
  const w = r.watch('AAPL');
  await waitFor(() => w.status() === 'live');
  await advance(14_000);
  await r.trade('AAPL', 241);
  await advance(seconds * 1000);
  const s = w.status();
  await r.done();
  return s;
}

async function symbolsCap(n: number) {
  const r = await rig(OPEN);
  const ws = Array.from({ length: n }, (_, i) => r.watch(`S${String(i).padStart(2, '0')}`));
  await waitFor(() => r.fake.subs.trades.size === Math.min(n, 30));
  await advance(100);
  const result = `upstream ${r.fake.subs.trades.size}, last watcher ${ws.at(-1)!.status()}`;
  await r.done();
  return result;
}

// Watch at `from`, then step to `to` and run one 15 s tick (+10 s for the idle close).
async function boundary(from: string, to: string) {
  const r = await rig(from);
  const w = r.watch('AAPL');
  await settleUntil(() => w.status() === 'closed' || (w.status() === 'live' && r.fake.subs.trades.has('AAPL')));
  const before = `${w.status()}, ${r.fake.connections} conn`;
  clock.t = Date.parse(to) - 1000;
  await advance(15_000);
  await advance(10_000);
  await settleUntil(() => (w.status() === 'live' && r.fake.subs.trades.has('AAPL')) || (w.status() === 'closed' && r.fake.connections === 0));
  const after = `${w.status()}, ${r.fake.connections} conn`;
  await r.done();
  return `${before} -> ${after}`;
}

const CASES: Case[] = [
  { name: 'burst 1 trade/s for 5 s', expected: '5 trades -> 5 quotes, max 1/s, last = last trade: true', run: () => burst(1, 5) },
  { name: 'burst 10 trades/s for 3 s', expected: '30 trades -> 10 quotes, max 4/s, last = last trade: true', run: () => burst(10, 3) },
  { name: 'burst 100 trades/s for 1 s', expected: '100 trades -> 4 quotes, max 4/s, last = last trade: true', run: () => burst(100, 1) },
  { name: 'quiet 59 s during hours', expected: 'live', run: () => quiet(59) },
  { name: 'quiet 61 s during hours (15 s tick lands at +61 s)', expected: 'stale', run: () => quiet(61) },
  { name: '30 symbols', expected: 'upstream 30, last watcher live', run: () => symbolsCap(30) },
  { name: '31 symbols', expected: 'upstream 30, last watcher unavailable symbol-cap', run: () => symbolsCap(31) },
  { name: 'Mon 09:29 NY -> 09:29:59 (still closed)', expected: 'closed, 0 conn -> closed, 0 conn', run: () => boundary('2026-12-07T14:29:00Z', '2026-12-07T14:29:45Z') },
  { name: 'Mon 09:29 NY -> 09:30 (opens)', expected: 'closed, 0 conn -> live, 1 conn', run: () => boundary('2026-12-07T14:29:00Z', '2026-12-07T14:30:00Z') },
  { name: 'Mon 15:59 NY -> 15:59:59 (stays open)', expected: 'live, 1 conn -> live, 1 conn', run: () => boundary('2026-12-07T20:59:00Z', '2026-12-07T20:59:35Z') },
  { name: 'Mon 15:59 NY -> 16:00 (closes, upstream closed 10 s later)', expected: 'live, 1 conn -> closed, 0 conn', run: () => boundary('2026-12-07T20:59:00Z', '2026-12-07T21:00:00Z') },
  {
    name: '402 wrong key: no retry for 60 s',
    expected: 'unavailable auth-failed, 1 handshake',
    run: async () => {
      const r = await rig(OPEN, { keyId: 'wrong' });
      const w = r.watch('AAPL');
      await waitFor(() => w.status() === 'unavailable auth-failed');
      await advance(60_000);
      const result = `${w.status()}, ${r.fake.handshakes.length} handshake`;
      await r.done();
      return result;
    },
  },
  {
    name: '405 symbol limit on the 2nd symbol',
    expected: 'AAPL live, NVDA unavailable symbol-cap',
    run: async () => {
      const r = await rig(OPEN);
      const a = r.watch('AAPL');
      await waitFor(() => r.fake.subs.trades.has('AAPL'));
      r.fake.rejectNextSubscribe();
      const n = r.watch('NVDA');
      await waitFor(() => n.status() === 'unavailable symbol-cap');
      const result = `AAPL ${a.status()}, NVDA ${n.status()}`;
      await r.done();
      return result;
    },
  },
  {
    name: '406 connection limit: next attempt >= 30 s',
    expected: '1 handshake at +29.9 s, 2 at +30 s, live',
    run: async () => {
      const r = await rig(OPEN);
      r.fake.refuseNextConnection();
      const w = r.watch('AAPL');
      await waitFor(() => r.stream.state === 'reconnecting');
      await advance(29_900);
      const early = r.fake.handshakes.length;
      await advance(100);
      await waitFor(() => w.status() === 'live');
      const result = `${early} handshake at +29.9 s, ${r.fake.handshakes.length} at +30 s, ${w.status()}`;
      await r.done();
      return result;
    },
  },
  {
    name: '407 slow client: reconnects',
    expected: 'reconnecting -> live, 2 handshakes',
    run: async () => {
      const r = await rig(OPEN);
      const w = r.watch('AAPL');
      await waitFor(() => w.status() === 'live');
      r.fake.slowClient();
      await waitFor(() => w.status() === 'reconnecting');
      const mid = w.status();
      await advance(0);
      await waitFor(() => w.status() === 'live');
      const result = `${mid} -> ${w.status()}, ${r.fake.handshakes.length} handshakes`;
      await r.done();
      return result;
    },
  },
  {
    name: 'drop and resync',
    expected: '1 resubscribe [AAPL,NVDA], snapshot reread 2x, quotes pushed after resync 2',
    run: async () => {
      const r = await rig(OPEN);
      const a = r.watch('AAPL');
      const n = r.watch('NVDA');
      await waitFor(() => r.fake.subs.trades.size === 2 && a.quotes().length === 1 && n.quotes().length === 1);
      const before = { msgs: r.fake.messages.length, snaps: r.snapshots.calls };
      r.fake.drop();
      await waitFor(() => a.status() === 'reconnecting');
      await advance(0);
      await waitFor(() => r.snapshots.calls === before.snaps + 2 && a.quotes().length === 2 && n.quotes().length === 2);
      const subs = r.fake.messages.slice(before.msgs).filter((m) => m.action === 'subscribe');
      const result = `${subs.length} resubscribe [${(subs[0]?.trades as string[]).sort().join(',')}], snapshot reread ${r.snapshots.calls - before.snaps}x, quotes pushed after resync ${a.quotes().length - 1 + n.quotes().length - 1}`;
      await r.done();
      return result;
    },
  },
  {
    name: 'REST vs push after 20 trades (NVDA, recorded snapshot)',
    expected: 'price equal, asOf equal, change equal',
    run: async () => {
      const r = await rig(OPEN, { recorded: true });
      const w = r.watch('NVDA');
      await waitFor(() => r.fake.subs.trades.has('NVDA') && w.quotes().length === 1);
      for (let i = 0; i < 20; i++) {
        await r.trade('NVDA', 157 + i / 4);
        await advance(100);
      }
      await advance(250);
      const pushed = w.quotes().at(-1)!.e;
      const view = await r.symbols.getView('NVDA', '1D');
      await r.done();
      if (pushed.kind !== 'quote') return 'no quote';
      const eq = (a: unknown, b: unknown) => (a === b ? 'equal' : `${a} vs ${b}`);
      return `price ${eq(view.quote.price, pushed.price)}, asOf ${eq(view.quote.asOf, pushed.asOf)}, change ${eq(
        view.quote.changePct24h.toFixed(9),
        pushed.changePct24h?.toFixed(9),
      )}`;
    },
  },
];

// No top-level await: tsx runs this file as CommonJS.
async function main() {
  const rows: string[] = [];
  let passed = 0;
  for (const [i, c] of CASES.entries()) {
    const actual = await c.run();
    const ok = actual === c.expected;
    if (ok) passed++;
    rows.push(`| ${i + 1} | ${c.name} | ${c.expected} | ${actual} | ${ok ? 'pass' : 'FAIL'} |`);
    console.log(`${ok ? 'pass' : 'FAIL'} ${c.name}: ${actual}`);
  }
  const md = `# Live evals

Run ${new Date().toISOString()} with \`npx tsx scripts/live-evals.ts\` (offline: the real stream client and live
service against the fake Alpaca stream server in \`services/api/src/providers/__fixtures__/alpaca/fake-stream.ts\`,
fixture or recorded REST snapshots, a virtual clock; no keys, no network).

**${passed}/${CASES.length} pass.**

Limits under test: quotes coalesced per symbol to one per 250 ms (at most 4/s); stale after more than 60 s without
a trade during hours, checked on the 15 s tick; 30 streamed symbols; market-hours gate weekdays 09:30-16:00
New York; upstream closed 10 s after the last watcher leaves; reconnect with full jitter (random fixed at 0
here), at least 30 s after a 406.

| # | Case | Expected | Actual | |
| --- | --- | --- | --- | --- |
${rows.join('\n')}
`;
  writeFileSync(out, md);
  console.log(`${passed}/${CASES.length} pass, wrote ${out}`);
  process.exit(passed === CASES.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
