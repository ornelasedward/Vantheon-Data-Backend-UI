import { z } from 'zod';
import type { Candle, Range } from '@/lib/candles';
import { getQuote, type Quote } from '@/lib/market';
import { UpstreamError } from '../errors';
import { isMarketOpen } from '../market-hours';
import { BudgetExceededError, createRateBudget, type RateBudget } from './budget';
import type { MarketProvider, Snapshot } from './fixture';

const BASE_URL = 'https://data.alpaca.markets';
const TIMEOUT_MS = 5000;
const MAX_RETRIES = 2;
const MAX_BACKOFF_MS = 2000;
const MAX_PAGES = 3;
const DAY_MS = 86_400_000;
// Alpaca's free data plan allows 200 requests per minute; one budget per process.
export const ALPACA_REQUESTS_PER_MINUTE = 200;
const WARN_EVERY_MS = 60_000;

// Upstream shapes, parsed at the boundary. Extra fields (n, vw, quote, minute bar) are dropped.
const Bar = z.object({ t: z.string(), o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number() });
const RawSnapshot = z.object({ latestTrade: z.object({ p: z.number(), t: z.string() }), dailyBar: Bar, prevDailyBar: Bar });
const Snapshots = z.record(z.string(), RawSnapshot);
const BarsPage = z.object({ bars: z.record(z.string(), z.array(Bar)).nullable(), next_page_token: z.string().nullable() });

const BARS: Record<Range, { timeframe: string; days: number }> = {
  '1D': { timeframe: '5Min', days: 5 },
  '1W': { timeframe: '1Hour', days: 7 },
  '1M': { timeframe: '1Day', days: 31 },
  '1Y': { timeframe: '1Day', days: 366 },
};

const nyDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function backoffMs(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  return Math.min(250 * 2 ** attempt * (0.5 + Math.random() / 2), MAX_BACKOFF_MS);
}

export function createAlpacaProvider(opts: {
  keyId: string;
  secretKey: string;
  fetch?: typeof fetch;
  now?: () => Date;
  // Called once per HTTP attempt (retries and pages included), for the upstream call count.
  onCall?: (path: string) => void;
  // Outbound budget, taken before every HTTP attempt; a refusal is a BudgetExceededError, never retried.
  budget?: RateBudget;
  log?: { warn(obj: object, msg: string): void };
}): MarketProvider {
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  const budget = opts.budget ?? createRateBudget({ perMinute: ALPACA_REQUESTS_PER_MINUTE });
  const headers = { 'APCA-API-KEY-ID': opts.keyId, 'APCA-API-SECRET-KEY': opts.secretKey };
  let warnedAt = -Infinity;

  // One warning per minute while refusing, not one per refusal.
  function refuse(path: string): never {
    const at = now().getTime();
    if (at - warnedAt >= WARN_EVERY_MS) {
      warnedAt = at;
      opts.log?.warn({ provider: 'alpaca', path, perMinute: ALPACA_REQUESTS_PER_MINUTE }, 'alpaca budget exhausted');
    }
    throw new BudgetExceededError(`alpaca ${path}: budget of ${ALPACA_REQUESTS_PER_MINUTE}/min used`, 'alpaca');
  }

  // One GET with feed=iex. Retries timeouts, 429 and 5xx up to MAX_RETRIES; anything else is an UpstreamError.
  async function get(path: string, params: Record<string, string>): Promise<unknown> {
    const url = new URL(path, BASE_URL);
    for (const [k, v] of Object.entries({ ...params, feed: 'iex' })) url.searchParams.set(k, v);

    for (let attempt = 0; ; attempt++) {
      if (!budget.tryTake()) refuse(path);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      let res: Response;
      try {
        opts.onCall?.(path);
        res = await fetchFn(url, { headers, signal: controller.signal });
      } catch (err) {
        if (!controller.signal.aborted) throw new UpstreamError(`alpaca ${path}: ${(err as Error).message}`, 'alpaca');
        if (attempt >= MAX_RETRIES) throw new UpstreamError(`alpaca ${path}: timed out after ${TIMEOUT_MS} ms`, 'alpaca');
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
  }

  function parse<T>(schema: z.ZodType<T>, body: unknown, path: string): T {
    const result = schema.safeParse(body);
    if (!result.success) throw new UpstreamError(`alpaca ${path}: unexpected response shape`, 'alpaca');
    return result.data;
  }

  async function getSnapshot(symbol: string): Promise<Snapshot | null> {
    const path = '/v2/stocks/snapshots';
    const snap = parse(Snapshots, await get(path, { symbols: symbol }), path)[symbol];
    if (!snap) return null;

    const price = snap.latestTrade.p;
    const quote: Quote = {
      symbol,
      name: getQuote(symbol)?.name ?? symbol,
      assetClass: 'equity',
      price,
      changePct24h: (price / snap.prevDailyBar.c - 1) * 100,
      asOf: new Date(snap.latestTrade.t).toISOString(),
      source: 'alpaca-iex',
      delayed: false,
      marketOpen: isMarketOpen(now()),
    };
    return { quote, dayHigh: snap.dailyBar.h, dayLow: snap.dailyBar.l, dayVolume: snap.dailyBar.v };
  }

  async function getBars(symbol: string, range: Range): Promise<Candle[] | null> {
    const path = '/v2/stocks/bars';
    const { timeframe, days } = BARS[range];
    const params: Record<string, string> = {
      symbols: symbol,
      timeframe,
      start: new Date(now().getTime() - days * DAY_MS).toISOString(),
      adjustment: 'split',
      sort: 'asc',
      limit: '10000',
    };
    const raw: z.infer<typeof Bar>[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = parse(BarsPage, await get(path, params), path);
      raw.push(...(body.bars?.[symbol] ?? []));
      if (!body.next_page_token) break;
      params.page_token = body.next_page_token;
    }
    if (raw.length === 0) return null;

    let bars: Candle[] = raw.map((b) => ({ t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }));
    if (range === '1D') {
      // Keep the last New York session only.
      const last = nyDate.format(bars.at(-1)!.t);
      bars = bars.filter((b) => nyDate.format(b.t) === last);
    }
    return bars;
  }

  return { name: 'alpaca', getSnapshot, getBars };
}
