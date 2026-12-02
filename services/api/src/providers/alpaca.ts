import { z } from 'zod';
import { rangeStartDate, type Candle, type Range } from '@/lib/candles';
import { getQuote, type Quote } from '@/lib/market';
import { UpstreamError } from '../errors';
import { isMarketOpen, nyDate } from '../market-hours';
import { BudgetExceededError, createRateBudget, type RateBudget } from './budget';
import type { Asset, AssetsProvider, DailyHistory, MarketProvider, Snapshot } from './fixture';

const BASE_URL = 'https://data.alpaca.markets';
const TIMEOUT_MS = 5000;
// The asset list is a multi-MB body.
const ASSETS_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 2;
const MAX_BACKOFF_MS = 2000;
const MAX_PAGES = 3;
const DAY_MS = 86_400_000;
// Alpaca's free data plan allows 200 requests per minute; one budget per process.
export const ALPACA_REQUESTS_PER_MINUTE = 200;
// The Trading API has its own limit (200 per minute), so its own budget.
export const ALPACA_TRADING_REQUESTS_PER_MINUTE = 200;
const WARN_EVERY_MS = 60_000;
// Snapshot and 1D bars reads made within this window go out as one multi-symbol request (DATA-AUDIT F1).
const BATCH_WINDOW_MS = 5;
// Symbols per /v2/stocks/snapshots request; Alpaca documents no maximum, this keeps the URL short.
const SNAPSHOT_CHUNK = 100;
// Symbols per 1D /v2/stocks/bars request: `limit` counts bars across all symbols, and 5 days of IEX
// 5Min bars is about 390 per symbol, so 20 fit one page.
const BARS_1D_CHUNK = 20;

// Upstream shapes, parsed at the boundary. Extra fields (n, vw, quote, minute bar) are dropped.
const Bar = z.object({ t: z.string(), o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number() });
const RawSnapshot = z.object({ latestTrade: z.object({ p: z.number(), t: z.string() }), dailyBar: Bar, prevDailyBar: Bar });
const Snapshots = z.record(z.string(), RawSnapshot);
const BarsPage = z.object({ bars: z.record(z.string(), z.array(Bar)).nullable(), next_page_token: z.string().nullable() });
const Assets = z.array(z.object({ symbol: z.string(), name: z.string(), tradable: z.boolean(), exchange: z.string(), status: z.string() }));

// YTD starts on Jan 1 New York (rangeStartDate), not a fixed number of days back.
const BARS: Record<Range, { timeframe: string; days: number | null }> = {
  '1D': { timeframe: '5Min', days: 5 },
  '1W': { timeframe: '1Hour', days: 7 },
  '1M': { timeframe: '1Day', days: 31 },
  '3M': { timeframe: '1Day', days: 92 },
  YTD: { timeframe: '1Day', days: null },
  '1Y': { timeframe: '1Day', days: 366 },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function backoffMs(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  return Math.min(250 * 2 ** attempt * (0.5 + Math.random() / 2), MAX_BACKOFF_MS);
}

type ClientOptions = {
  keyId: string;
  secretKey: string;
  fetch?: typeof fetch;
  now?: () => Date;
  // Called once per HTTP attempt (retries and pages included), for the upstream call count.
  onCall?: (path: string) => void;
  // Outbound budget, taken before every HTTP attempt; a refusal is a BudgetExceededError, never retried.
  budget?: RateBudget;
  log?: { warn(obj: object, msg: string): void };
  // How long snapshot and 1D bars reads are collected before one request; default BATCH_WINDOW_MS.
  batchWindowMs?: number;
};

// One Alpaca host: GET with the APCA headers, a timeout, retries and a budget. `params` go on every request.
function createClient(
  opts: ClientOptions,
  host: { baseUrl: string; timeoutMs: number; perMinute: number; params?: Record<string, string> },
) {
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  const budget = opts.budget ?? createRateBudget({ perMinute: host.perMinute });
  const headers = { 'APCA-API-KEY-ID': opts.keyId, 'APCA-API-SECRET-KEY': opts.secretKey };
  let warnedAt = -Infinity;

  // One warning per minute while refusing, not one per refusal.
  function refuse(path: string): never {
    const at = now().getTime();
    if (at - warnedAt >= WARN_EVERY_MS) {
      warnedAt = at;
      opts.log?.warn({ provider: 'alpaca', path, perMinute: host.perMinute }, 'alpaca budget exhausted');
    }
    throw new BudgetExceededError(`alpaca ${path}: budget of ${host.perMinute}/min used`, 'alpaca');
  }

  // Retries timeouts, 429 and 5xx up to MAX_RETRIES; anything else is an UpstreamError.
  return async function get(path: string, params: Record<string, string>): Promise<unknown> {
    const url = new URL(path, host.baseUrl);
    for (const [k, v] of Object.entries({ ...params, ...host.params })) url.searchParams.set(k, v);

    for (let attempt = 0; ; attempt++) {
      if (!budget.tryTake()) refuse(path);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), host.timeoutMs);
      let res: Response;
      try {
        opts.onCall?.(path);
        res = await fetchFn(url, { headers, signal: controller.signal });
      } catch (err) {
        if (!controller.signal.aborted) throw new UpstreamError(`alpaca ${path}: ${(err as Error).message}`, 'alpaca');
        if (attempt >= MAX_RETRIES) throw new UpstreamError(`alpaca ${path}: timed out after ${host.timeoutMs} ms`, 'alpaca');
        await sleep(backoffMs(attempt, null));
        continue;
      } finally {
        clearTimeout(timer);
      }

      if (res.ok) {
        try {
          return await res.json();
        } catch {
          throw new UpstreamError(`alpaca ${path}: response is not JSON`, 'alpaca');
        }
      }
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        await sleep(backoffMs(attempt, res.headers.get('retry-after')));
        continue;
      }
      throw new UpstreamError(`alpaca ${path}: HTTP ${res.status}`, 'alpaca');
    }
  };
}

// Collects symbols for `windowMs` after the first one, dedupes them and runs `load` once per chunk; each
// caller gets its own symbol's value (absent → null). A rejected chunk rejects every caller in it with the
// same error, and the cache (cached()) then serves each key its own last-good value.
function createBatcher<V>(
  load: (symbols: string[]) => Promise<Map<string, V>>,
  opts: { windowMs: number; chunk: number },
): (symbol: string) => Promise<V | null> {
  type Waiter = { resolve: (value: V | null) => void; reject: (err: unknown) => void };
  let pending: Map<string, Waiter[]> | null = null;

  function flush(batch: Map<string, Waiter[]>) {
    const symbols = [...batch.keys()];
    for (let i = 0; i < symbols.length; i += opts.chunk) {
      const chunk = symbols.slice(i, i + opts.chunk);
      load(chunk).then(
        (values) => chunk.forEach((s) => batch.get(s)!.forEach((w) => w.resolve(values.get(s) ?? null))),
        (err) => chunk.forEach((s) => batch.get(s)!.forEach((w) => w.reject(err))),
      );
    }
  }

  return (symbol) =>
    new Promise<V | null>((resolve, reject) => {
      if (!pending) {
        const batch = (pending = new Map());
        setTimeout(() => {
          pending = null;
          flush(batch);
        }, opts.windowMs);
      }
      const waiters = pending.get(symbol) ?? [];
      waiters.push({ resolve, reject });
      pending.set(symbol, waiters);
    });
}

function parse<T>(schema: z.ZodType<T>, body: unknown, path: string): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new UpstreamError(`alpaca ${path}: unexpected response shape`, 'alpaca');
  return result.data;
}

// Alpaca's active, tradable US equities from the Trading API (`baseUrl`: paper or live host), OTC dropped
// (IEX rarely covers it). Read-only; the same keys as market data. Cached by services/universe.ts.
export function createAlpacaAssetsProvider(opts: ClientOptions & { baseUrl: string }): AssetsProvider {
  const get = createClient(opts, { baseUrl: opts.baseUrl, timeoutMs: ASSETS_TIMEOUT_MS, perMinute: ALPACA_TRADING_REQUESTS_PER_MINUTE });
  return {
    name: 'alpaca',
    async listAssets(): Promise<Asset[]> {
      const path = '/v2/assets';
      const rows = parse(Assets, await get(path, { status: 'active', asset_class: 'us_equity' }), path);
      return rows.filter((r) => r.tradable && r.exchange !== 'OTC').map((r) => ({ symbol: r.symbol, name: r.name }));
    },
  };
}

// `nameOf`: the company name from the asset list (services/universe.ts), when loaded.
export function createAlpacaProvider(
  opts: ClientOptions & { nameOf?: (symbol: string) => string | undefined },
): MarketProvider {
  const now = opts.now ?? (() => new Date());
  // Market data: every request asks for the IEX feed.
  const get = createClient(opts, { baseUrl: BASE_URL, timeoutMs: TIMEOUT_MS, perMinute: ALPACA_REQUESTS_PER_MINUTE, params: { feed: 'iex' } });

  function toSnapshot(symbol: string, snap: z.infer<typeof RawSnapshot>): Snapshot {
    const price = snap.latestTrade.p;
    const quote: Quote = {
      symbol,
      name: opts.nameOf?.(symbol) ?? getQuote(symbol)?.name ?? symbol,
      assetClass: 'equity',
      price,
      changePct24h: (price / snap.prevDailyBar.c - 1) * 100,
      asOf: new Date(snap.latestTrade.t).toISOString(),
      source: 'alpaca-iex',
      delayed: false,
      marketOpen: isMarketOpen(now()),
    };
    const daily = snap.dailyBar;
    const todayBar =
      nyDate(Date.parse(daily.t)) === nyDate(now())
        ? { t: Date.parse(daily.t), o: daily.o, h: daily.h, l: daily.l, c: daily.c, v: daily.v }
        : null;
    return { quote, dayHigh: daily.h, dayLow: daily.l, dayVolume: daily.v, prevClose: snap.prevDailyBar.c, todayBar };
  }

  // Split-adjusted bars per symbol, ascending, following next_page_token up to MAX_PAGES. A page holds
  // bars for any of the symbols, so each symbol's bars are merged across pages.
  async function fetchBarsMany(symbols: string[], query: Record<string, string>): Promise<Map<string, Candle[]>> {
    const path = '/v2/stocks/bars';
    const params: Record<string, string> = { symbols: symbols.join(','), ...query, adjustment: 'split', sort: 'asc', limit: '10000' };
    const raw = new Map<string, z.infer<typeof Bar>[]>(symbols.map((s) => [s, []]));
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = parse(BarsPage, await get(path, params), path);
      for (const s of symbols) raw.get(s)!.push(...(body.bars?.[s] ?? []));
      if (!body.next_page_token) break;
      params.page_token = body.next_page_token;
    }
    return new Map([...raw].map(([s, bars]) => [s, bars.map((b) => ({ t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }))]));
  }

  const fetchBars = async (symbol: string, query: Record<string, string>) => (await fetchBarsMany([symbol], query)).get(symbol)!;

  const windowMs = opts.batchWindowMs ?? BATCH_WINDOW_MS;

  const snapshotBatch = createBatcher(
    async (symbols) => {
      const path = '/v2/stocks/snapshots';
      const snaps = parse(Snapshots, await get(path, { symbols: symbols.join(',') }), path);
      return new Map(symbols.filter((s) => snaps[s]).map((s) => [s, toSnapshot(s, snaps[s])]));
    },
    { windowMs, chunk: SNAPSHOT_CHUNK },
  );

  // 1D: the last New York session of each symbol's 5Min bars; no bars → absent (null).
  const bars1DBatch = createBatcher(
    async (symbols) => {
      const start = new Date(now().getTime() - BARS['1D'].days! * DAY_MS).toISOString();
      const many = await fetchBarsMany(symbols, { timeframe: BARS['1D'].timeframe, start });
      const result = new Map<string, Candle[]>();
      for (const [s, bars] of many) {
        if (bars.length === 0) continue;
        const last = nyDate(bars.at(-1)!.t);
        result.set(s, bars.filter((b) => nyDate(b.t) === last));
      }
      return result;
    },
    { windowMs, chunk: BARS_1D_CHUNK },
  );

  async function getBars(symbol: string, range: Range): Promise<Candle[] | null> {
    if (range === '1D') return bars1DBatch(symbol);
    const { timeframe, days } = BARS[range];
    const start = days === null ? rangeStartDate('YTD', now()) : new Date(now().getTime() - days * DAY_MS).toISOString();
    const bars = await fetchBars(symbol, { timeframe, start });
    return bars.length === 0 ? null : bars;
  }

  // Closed sessions only: a bar dated today (New York) is still forming and comes from the snapshot.
  const dailyHistory: DailyHistory = {
    source: 'alpaca-iex',
    adjustment: 'split',
    has: () => true,
    async get(symbol, from, to) {
      const today = nyDate(now());
      const bars = await fetchBars(symbol, { timeframe: '1Day', start: from, end: to });
      return bars.filter((b) => {
        const date = nyDate(b.t);
        return date >= from && date <= to && date < today;
      });
    },
  };

  return { name: 'alpaca', getSnapshot: snapshotBatch, getBars, dailyHistory };
}
