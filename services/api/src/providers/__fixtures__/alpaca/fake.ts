import bars1Day from './bars-1day.json';
import barsEmpty from './bars-empty.json';
import bars5MinPage1 from './bars-5min-page1.json';
import bars5MinPage2 from './bars-5min-page2.json';
import snapshotsNvda from './snapshots-nvda.json';

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// Fake Alpaca: answers from the recorded JSON by path, timeframe and page token; records every request.
// Used by the provider and service tests and by scripts/cache-evals.ts (offline).
export function fakeAlpaca() {
  const requests: { url: URL; headers: Record<string, string> }[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, headers: init?.headers as Record<string, string> });
    const symbols = url.searchParams.get('symbols');
    if (url.pathname === '/v2/stocks/snapshots') return json(symbols === 'NVDA' ? snapshotsNvda : {});
    if (symbols !== 'NVDA') return json(barsEmpty);
    if (url.searchParams.get('timeframe') === '5Min')
      return json(url.searchParams.get('page_token') ? bars5MinPage2 : bars5MinPage1);
    return json(bars1Day);
  };
  return { fetch, requests };
}
