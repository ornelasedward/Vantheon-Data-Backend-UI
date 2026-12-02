import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api-config';
import { apiGet, apiPost } from './client';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stubFetch(...responses: (Response | Error)[]) {
  const fetch = vi.fn(async () => {
    const next = responses.shift()!;
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('apiGet', () => {
  it('returns data on 200', async () => {
    const fetch = stubFetch(json(200, [{ t: 1 }]));
    expect(await apiGet('/api/symbols/NVDA/bars')).toEqual({ data: [{ t: 1 }], error: null, status: 200 });
    expect(fetch).toHaveBeenCalledWith(`${API_BASE}/api/symbols/NVDA/bars`, expect.anything());
  });
  it('returns the error code on 404 without throwing', async () => {
    stubFetch(json(404, { code: 'SYMBOL_NOT_FOUND', message: 'Unknown symbol ZZZZ' }));
    expect(await apiGet('/api/symbols/ZZZZ')).toMatchObject({
      data: null,
      error: 'Unknown symbol ZZZZ',
      status: 404,
      code: 'SYMBOL_NOT_FOUND',
    });
  });
  it('returns status 0 when fetch rejects', async () => {
    stubFetch(new TypeError('fetch failed'));
    expect(await apiGet('/health')).toMatchObject({ data: null, status: 0, code: 'NETWORK' });
  });
  it('retries a 500 but not a 400', async () => {
    const retried = stubFetch(json(500, { code: 'INTERNAL', message: 'x' }), json(200, { status: 'ok' }));
    expect((await apiGet('/health', { retries: 1 })).status).toBe(200);
    expect(retried).toHaveBeenCalledTimes(2);

    const once = stubFetch(json(400, { code: 'INVALID_RANGE', message: 'x' }), json(200, {}));
    expect((await apiGet('/api/symbols/NVDA?range=5Y', { retries: 1 })).status).toBe(400);
    expect(once).toHaveBeenCalledTimes(1);
  });
});

describe('apiPost', () => {
  it('sends a JSON body', async () => {
    const fetch = stubFetch(json(200, { text: 'hi' }));
    expect((await apiPost('/api/chat', { message: 'hi' })).data).toEqual({ text: 'hi' });
    expect(fetch).toHaveBeenCalledWith(
      `${API_BASE}/api/chat`,
      expect.objectContaining({ method: 'POST', body: '{"message":"hi"}' }),
    );
  });
});
