import { DAILY_RANGES, rangeStartDate, type Candle, type DailyRange, type Range } from '@/lib/candles';
import { buildSymbolView, type SymbolView } from '@/lib/symbol-view';
import { cached, readEntry, writeEntry, type CacheStore } from '../cache/store';
import { keys } from '../cache/keys';
import { ApiError, UpstreamError } from '../errors';
import { isMarketOpen, nextMarketOpen, nyDate } from '../market-hours';
import type { MarketProvider, Snapshot } from '../providers/fixture';
import type { DailyBarsService } from './daily-bars';

// TTLs (seconds), one per upstream call. Snapshot: live quote while the market is open (and crypto
// always); held until the next open while an equity market is closed. 1D bars: today's candles.
// 1M/3M/YTD/1Y: closed history, which never changes (equities with stored history skip this cache). 1W: its last hourly bar forms during a session, so 5 min
// while the market is open; 4 h (and never past the next open) while it is closed.
export const SNAPSHOT_TTL = 5;
export const BARS_TTL: Record<Range, number> = { '1D': 60, '1W': 14_400, '1M': 14_400, '3M': 14_400, YTD: 14_400, '1Y': 14_400 };
export const BARS_1W_OPEN_TTL = 300;
// Grace windows (seconds) past each TTL: the old value is served at once while one background refresh
// runs. None for a snapshot held until the next open, so the open never serves a closed-market quote.
export const SNAPSHOT_GRACE = 30;
export const BARS_GRACE: Record<Range, number> = { '1D': 60, '1W': 300, '1M': 300, '3M': 300, YTD: 300, '1Y': 300 };

const secondsUntilOpen = (at: Date) => Math.ceil((nextMarketOpen(at).getTime() - at.getTime()) / 1000);

const isDaily = (range: Range): range is DailyRange => (DAILY_RANGES as readonly Range[]).includes(range);

function upstreamError(err: unknown, provider: MarketProvider): unknown {
  if (!(err instanceof UpstreamError)) return err;
  const name = err.provider ?? provider.name;
  return new ApiError(502, `${name.toUpperCase()}_UPSTREAM`, `${name} provider failed`, {}, 'upstream');
}

export type SymbolsService = ReturnType<typeof createSymbolsService>;

// `daily`: closed daily bars in SQLite, used for the daily ranges of symbols the provider has history for.
export function createSymbolsService(
  provider: MarketProvider,
  store: CacheStore,
  now: () => Date = () => new Date(),
  daily?: DailyBarsService,
  log?: { warn(obj: object, msg: string): void },
) {
  const clock = () => now().getTime();
  const onRefreshError = (key: string, err: unknown) =>
    log?.warn({ key, err: (err as Error).message }, 'background refresh failed, serving previous value');

  async function read<T>(
    symbol: string,
    key: string,
    ttlSeconds: number | ((value: T | null) => number),
    graceSeconds: number | ((value: T | null) => number),
    load: () => Promise<T | null>,
  ) {
    let result: { value: T | null; stale: boolean };
    try {
      result = await cached(store, key, ttlSeconds, load, { graceSeconds, now: clock, onRefreshError });
    } catch (err) {
      throw upstreamError(err, provider);
    }
    if (result.value === null) throw new ApiError(404, 'SYMBOL_NOT_FOUND', `Unknown symbol ${symbol}`);
    return { value: result.value, stale: result.stale };
  }

  const heldToOpen = (snap: Snapshot | null, at: Date) => snap?.quote.assetClass === 'equity' && !isMarketOpen(at);

  function snapshotTtl(snap: Snapshot | null): number {
    const at = now();
    if (!heldToOpen(snap, at)) return SNAPSHOT_TTL;
    return Math.max(SNAPSHOT_TTL, secondsUntilOpen(at));
  }

  const snapshotGrace = (snap: Snapshot | null): number => (heldToOpen(snap, now()) ? 0 : SNAPSHOT_GRACE);

  function barsTtl(range: Range): number {
    if (range !== '1W') return BARS_TTL[range];
    const at = now();
    if (isMarketOpen(at)) return BARS_1W_OPEN_TTL;
    return Math.min(BARS_TTL['1W'], secondsUntilOpen(at));
  }

  const bars = (symbol: string, range: Range) =>
    read(symbol, keys.bars(symbol, range), () => barsTtl(range), BARS_GRACE[range], () => provider.getBars(symbol, range));
  const snapshot = (symbol: string) =>
    read(symbol, keys.snapshot(symbol), snapshotTtl, snapshotGrace, () => provider.getSnapshot(symbol));

  const stored = (symbol: string) => (daily && provider.dailyHistory?.has(symbol) ? daily : null);

  async function closed(history: DailyBarsService, symbol: string, from: string) {
    try {
      return await history.getClosed(symbol, from);
    } catch (err) {
      throw upstreamError(err, provider);
    }
  }

  // Closed bars from `from` on, then today's forming bar from the snapshot when it is newer.
  function series(closedBars: Candle[], from: string, todayBar: Candle | null): Candle[] {
    const bars = closedBars.filter((b) => nyDate(b.t) >= from);
    const last = closedBars.at(-1);
    if (todayBar && (!last || nyDate(todayBar.t) > nyDate(last.t))) bars.push(todayBar);
    return bars;
  }

  return {
    // One cached read per upstream call; a refresh inside the bars TTL costs one snapshot call.
    // Stored history: the snapshot first (an unknown symbol is a 404 before anything is written), then one
    // year of closed bars from SQLite, sliced for the chart and the 52w stats. Intraday charts stay cached.
    async getView(symbol: string, range: Range): Promise<SymbolView> {
      const history = stored(symbol);
      if (history) {
        const snap = await snapshot(symbol);
        const at = now();
        const [year, intraday] = await Promise.all([
          closed(history, symbol, rangeStartDate('1Y', at)),
          isDaily(range) ? null : bars(symbol, range),
        ]);
        const { todayBar } = snap.value;
        const chart = isDaily(range) ? series(year.bars, rangeStartDate(range, at), todayBar) : intraday!.value;
        const yearBars = series(year.bars, rangeStartDate('1Y', at), todayBar);
        return buildSymbolView(snap.value, range, chart, yearBars, snap.stale || year.stale || !!intraday?.stale);
      }

      const rangeBars = bars(symbol, range);
      const [snap, chart, year] = await Promise.all([
        snapshot(symbol),
        rangeBars,
        range === '1Y' ? rangeBars : bars(symbol, '1Y'),
      ]);
      return buildSymbolView(snap.value, range, chart.value, year.value, snap.stale || chart.stale || year.stale);
    },
    async getBars(symbol: string, range: Range): Promise<Candle[]> {
      // Bars have no stale flag; last-good bars and SQLite history are served as-is.
      // Daily ranges fill one year (as getView does) and slice it, so any order of tabs is one fill.
      const history = stored(symbol);
      if (history && isDaily(range)) {
        const snap = await snapshot(symbol);
        const at = now();
        const year = await closed(history, symbol, rangeStartDate('1Y', at));
        return series(year.bars, rangeStartDate(range, at), snap.value.todayBar);
      }
      const { value } = await bars(symbol, range);
      return value;
    },
    // The live layer (services/live.ts) reads and writes the same snapshot entry, so REST and the stream agree.
    getSnapshot: snapshot,
    // A fresh provider read stored over the cached snapshot; used after the stream reconnects.
    async refreshSnapshot(symbol: string): Promise<Snapshot | null> {
      const snap = await provider.getSnapshot(symbol);
      if (snap) await writeEntry(store, keys.snapshot(symbol), snap, snapshotTtl(snap), snapshotGrace(snap), clock);
      return snap;
    },
    // Write-through of one streamed trade into the cached snapshot; null (nothing written) when no
    // snapshot is cached (past its grace window), so the next REST read loads one. Kept fresh for
    // SNAPSHOT_TTL while trades flow.
    async applyTrade(symbol: string, t: { price: number; size: number; at: string }, prevClose: number): Promise<Snapshot | null> {
      const key = keys.snapshot(symbol);
      const snap = await readEntry<Snapshot>(store, key);
      if (!snap) return null;
      // Keep prevClose and extend today's forming daily bar, so YTD/1Y charts end at the live price too.
      const today = snap.todayBar;
      const next: Snapshot = {
        ...snap,
        todayBar: today ? { ...today, h: Math.max(today.h, t.price), l: Math.min(today.l, t.price), c: t.price, v: (today.v ?? 0) + t.size } : today,
        quote: { ...snap.quote, price: t.price, changePct24h: (t.price / prevClose - 1) * 100, asOf: t.at, marketOpen: true },
        dayHigh: Math.max(snap.dayHigh, t.price),
        dayLow: Math.min(snap.dayLow, t.price),
        dayVolume: snap.dayVolume + t.size,
      };
      await writeEntry(store, key, next, SNAPSHOT_TTL, SNAPSHOT_GRACE, clock);
      return next;
    },
  };
}
