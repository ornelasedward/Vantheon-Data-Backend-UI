import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api-config';
import { apiGet, apiPost, backoffMs } from './client';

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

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
    vi.useFakeTimers();
    const pending = apiGet('/health', { retries: 1 });
    await vi.runAllTimersAsync();
    expect((await pending).status).toBe(200);
    expect(retried).toHaveBeenCalledTimes(2);
    vi.useRealTimers();

    const once = stubFetch(json(400, { code: 'INVALID_RANGE', message: 'x' }), json(200, {}));
    expect((await apiGet('/api/symbols/NVDA?range=5Y', { retries: 1 })).status).toBe(400);
    expect(once).toHaveBeenCalledTimes(1);
  });
});

describe('retry backoff', () => {
  it('backoffMs stays within [0, min(2000, 250·2^i))', () => {
    for (let i = 0; i <= 5; i++) {
      const cap = Math.min(2000, 250 * 2 ** i);
      expect(backoffMs(i, () => 0)).toBe(0);
      const high = backoffMs(i, () => 0.999);
      expect(high).toBeGreaterThan(0);
      expect(high).toBeLessThan(cap);
    }
  });
  it('waits the backoff before refetching a 500', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetch = stubFetch(json(500, { code: 'INTERNAL', message: 'x' }), json(200, { status: 'ok' }));
    const pending = apiGet('/health', { retries: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(124);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await pending).status).toBe(200);
    vi.mocked(Math.random).mockRestore();
  });
  it('an abort during the sleep returns without another fetch', async () => {
    vi.useFakeTimers();
    const fetch = stubFetch(json(500, { code: 'INTERNAL', message: 'x' }), json(200, { status: 'ok' }));
    const controller = new AbortController();
    const pending = apiGet('/health', { retries: 3, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    const result = await pending;
    expect(result.status).toBe(500);
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(1);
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
