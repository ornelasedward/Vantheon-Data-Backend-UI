import assets from './assets.json';
import bars1Day from './bars-1day.json';
import barsEmpty from './bars-empty.json';
import bars5MinPage1 from './bars-5min-page1.json';
import bars5MinPage2 from './bars-5min-page2.json';
import snapshotsNvda from './snapshots-nvda.json';

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// NVDA has no session on these weekdays (the fake's only holidays).
const HOLIDAYS = new Set(['2026-01-01', '2026-11-26']);
const DAY_MS = 86_400_000;
const nyHour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' });

// Deterministic NVDA 1Day bars for every weekday from start to end (default: the recorded last session,
// 2026-12-01), each stamped at New York midnight like Alpaca's. Prices depend only on the date.
function synthDailyBars(start: string, end = '2026-12-01') {
  const bars = [];
  for (let t = Date.parse(start.slice(0, 10)); t <= Date.parse(end.slice(0, 10)); t += DAY_MS) {
    const date = new Date(t).toISOString().slice(0, 10);
    const weekday = new Date(t).getUTCDay();
    if (weekday === 0 || weekday === 6 || HOLIDAYS.has(date)) continue;
    const at = [4, 5].map((h) => t + h * 3_600_000).find((x) => nyHour.format(x) === '00')!;
    const c = Math.round((150 + 10 * Math.sin(t / DAY_MS / 9)) * 100) / 100;
    bars.push({ t: new Date(at).toISOString().replace('.000Z', 'Z'), o: c - 0.5, h: c + 1, l: c - 1.5, c, v: 4_000_000, n: 50_000, vw: c });
  }
  return { bars: { NVDA: bars }, next_page_token: null };
}

// AMD answers with NVDA's recorded data under its own symbol, so a non-fixture stock has a card.
const asSymbol = (body: unknown, symbol: string) => JSON.parse(JSON.stringify(body).replaceAll('"NVDA"', `"${symbol}"`));

// One body for several symbols, as Alpaca answers a comma list: snapshots keyed by symbol, bars merged
// under `bars` with the shared next_page_token.
function merge(path: string, bodies: Record<string, unknown>[]) {
  if (path === '/v2/stocks/snapshots') return Object.assign({}, ...bodies);
  const pages = bodies as { bars: Record<string, unknown[]>; next_page_token: string | null }[];
  return { bars: Object.assign({}, ...pages.map((p) => p.bars)), next_page_token: pages[0]?.next_page_token ?? null };
}

// Fake Alpaca: answers from the recorded JSON by path, timeframe and page token; records every request.
// `symbols` is a comma list: each known symbol (NVDA, AMD and `opts.symbols`, all on NVDA's data) is in the
// answer, unknown ones are absent. `/v2/assets` (Trading API, any host) serves assets.json.
// `synthDaily`: 1Day requests get synthDailyBars for their start..end instead of the recorded three bars.
// `override`: per symbol (known too), replaces its entry (snapshot object or bars array) with the function's
// result; `undefined` drops the symbol from the answer.
// Used by the provider and service tests and by scripts/cache-evals.ts (offline).
export function fakeAlpaca(
  opts: { synthDaily?: boolean; symbols?: string[]; override?: Record<string, (entry: unknown) => unknown> } = {},
) {
  const override = opts.override ?? {};
  const known = new Set(['NVDA', 'AMD', ...(opts.symbols ?? []), ...Object.keys(override)]);
  const requests: { url: URL; headers: Record<string, string> }[] = [];
  const nvda = (url: URL): unknown => {
    if (url.pathname === '/v2/stocks/snapshots') return snapshotsNvda;
    if (url.searchParams.get('timeframe') === '5Min') return url.searchParams.get('page_token') ? bars5MinPage2 : bars5MinPage1;
    if (opts.synthDaily && url.searchParams.get('timeframe') === '1Day')
      return synthDailyBars(url.searchParams.get('start')!, url.searchParams.get('end') ?? undefined);
    return bars1Day;
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, headers: init?.headers as Record<string, string> });
    if (url.pathname === '/v2/assets') return json(assets);
    const symbols = (url.searchParams.get('symbols') ?? '').split(',').filter((s) => known.has(s));
    if (symbols.length === 0) return json(url.pathname === '/v2/stocks/snapshots' ? {} : barsEmpty);
    const body = merge(url.pathname, symbols.map((s) => asSymbol(nvda(url), s)));
    const entries: Record<string, unknown> = url.pathname === '/v2/stocks/snapshots' ? body : body.bars;
    for (const s of symbols.filter((s) => override[s])) {
      const entry = override[s](entries[s]);
      if (entry === undefined) delete entries[s];
      else entries[s] = entry;
    }
    return json(body);
  };
  return { fetch, requests };
}
