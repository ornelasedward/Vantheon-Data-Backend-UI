import { API_BASE } from '../api-config';

export type ApiResult<T> = { data: T | null; error: string | null; status: number; code?: string; retryAfterSeconds?: number };

const TIMEOUT_MS = 15_000;

// One attempt. Never throws: HTTP errors keep their { code, message }, network errors are status 0.
async function attempt<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<ApiResult<T>> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (err) {
    return { data: null, error: err instanceof Error ? err.message : 'Network error', status: 0, code: 'NETWORK' };
  }
  const body = await res.json().catch(() => undefined);
  if (res.ok) {
    if (body === undefined) return { data: null, error: 'Response is not JSON', status: res.status };
    return { data: body as T, error: null, status: res.status };
  }
  return {
    data: null,
    error: body?.message ?? `Request failed with status ${res.status}`,
    status: res.status,
    code: body?.code,
    retryAfterSeconds: body?.retryAfterSeconds,
  };
}

// Full jitter: a random wait in [0, min(2 s, 250 ms · 2^attempt)), so clients retrying together spread out.
export function backoffMs(attempt: number, random = Math.random): number {
  return random() * Math.min(2000, 250 * 2 ** attempt);
}

// Resolves after `ms`, or early when the signal aborts.
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

// Retries only network errors and 5xx, with jittered backoff between attempts.
async function request<T>(path: string, init: RequestInit, retries = 0, signal?: AbortSignal): Promise<ApiResult<T>> {
  for (let i = 0; ; i++) {
    const result = await attempt<T>(path, init, signal);
    const retryable = result.status === 0 || result.status >= 500;
    if (!retryable || i >= retries || signal?.aborted) return result;
    await sleep(backoffMs(i), signal);
    if (signal?.aborted) return result;
  }
}

export function apiGet<T>(path: string, opts: { retries?: number; signal?: AbortSignal } = {}): Promise<ApiResult<T>> {
  return request<T>(path, { method: 'GET' }, opts.retries, opts.signal);
}

export function apiPost<T>(path: string, body: unknown, opts: { retries?: number } = {}): Promise<ApiResult<T>> {
  return request<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, opts.retries);
}
