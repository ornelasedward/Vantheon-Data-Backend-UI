import { LruMap } from './lru';

export const CACHE_MAX_ENTRIES = 2000;
export const LAST_GOOD_MAX_ENTRIES = 2000;

export interface CacheStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
  // Size cap for the last-good map `cached()` keeps for this store.
  readonly lastGoodMaxEntries?: number;
}

// In-memory store; Redis replaces it later behind the same interface.
// Capped at maxEntries, least recently used evicted first (TTL is not considered).
export class MemoryCacheStore implements CacheStore {
  private entries: LruMap<string, { value: unknown; expiresAt: number }>;
  readonly lastGoodMaxEntries: number;

  constructor(
    private now: () => number = Date.now,
    opts: { maxEntries?: number; lastGoodMaxEntries?: number } = {},
  ) {
    this.entries = new LruMap(opts.maxEntries ?? CACHE_MAX_ENTRIES);
    this.lastGoodMaxEntries = opts.lastGoodMaxEntries ?? LAST_GOOD_MAX_ENTRIES;
  }

  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    this.entries.set(key, { value, expiresAt: this.now() + ttlSeconds * 1000 });
  }
}

// Per-store in-process state: in-flight loads (single-flight) and last-good values (lost on restart,
// capped at the store's lastGoodMaxEntries, least recently used evicted first).
const state = new WeakMap<CacheStore, { inflight: Map<string, Promise<unknown>>; lastGood: LruMap<string, unknown> }>();

function stateFor(store: CacheStore) {
  let s = state.get(store);
  if (!s) state.set(store, (s = { inflight: new Map(), lastGood: new LruMap(store.lastGoodMaxEntries ?? LAST_GOOD_MAX_ENTRIES) }));
  return s;
}

// What cached() writes under a key: the value and when it stops being fresh (epoch ms). The store only
// knows the hard TTL (ttl + grace), so a Redis store needs no new commands: SET key <entry> EX (ttl + grace).
export type CacheEntry<T> = { value: T; freshUntil: number };

export type CacheOptions<T> = {
  // Seconds past the TTL in which the old value is still served while one background refresh runs.
  graceSeconds?: number | ((value: T) => number);
  now?: () => number;
  // Called once per failed background refresh; the old value stays until its hard expiry.
  onRefreshError?: (key: string, err: unknown) => void;
};

const seconds = <T>(s: number | ((value: T) => number) | undefined, value: T) => (typeof s === 'function' ? s(value) : (s ?? 0));

// Value of a cached() entry still within its hard expiry; for write-through callers on a cached() key.
export async function readEntry<T>(store: CacheStore, key: string): Promise<T | undefined> {
  return (await store.get<CacheEntry<T>>(key))?.value;
}

export async function writeEntry<T>(
  store: CacheStore,
  key: string,
  value: T,
  ttlSeconds: number,
  graceSeconds: number,
  now: () => number = Date.now,
): Promise<void> {
  await store.set<CacheEntry<T>>(key, { value, freshUntil: now() + ttlSeconds * 1000 }, ttlSeconds + graceSeconds);
}

// Read-through, stale-while-revalidate: fresh hit -> value; past the TTL but inside the grace window ->
// the old value at once and one background refresh per key; miss (past grace) -> one shared load per key,
// and a failed load serves the last-good value as stale, or rethrows when there is none.
// `ttlSeconds` and `graceSeconds` may be functions of the loaded value; grace defaults to 0.
export async function cached<T>(
  store: CacheStore,
  key: string,
  ttlSeconds: number | ((value: T) => number),
  load: () => Promise<T>,
  opts: CacheOptions<T> = {},
): Promise<{ value: T; stale: boolean }> {
  const { inflight, lastGood } = stateFor(store);
  const now = opts.now ?? Date.now;

  // One load per key; a background refresh and readers past hard expiry share it.
  function start(): Promise<T> {
    const pending = (async () => {
      const value = await load();
      await writeEntry(store, key, value, seconds(ttlSeconds, value), seconds(opts.graceSeconds, value), now);
      lastGood.set(key, value);
      return value;
    })().finally(() => inflight.delete(key));
    inflight.set(key, pending);
    return pending;
  }

  const hit = await store.get<CacheEntry<T>>(key);
  if (hit !== undefined) {
    // A hit counts as a use, so a hot key keeps its last-good value.
    lastGood.get(key);
    if (now() >= hit.freshUntil && !inflight.has(key)) start().catch((err) => opts.onRefreshError?.(key, err));
    return { value: hit.value, stale: false };
  }

  const pending = (inflight.get(key) as Promise<T> | undefined) ?? start();
  try {
    return { value: await pending, stale: false };
  } catch (err) {
    if (lastGood.has(key)) return { value: lastGood.get(key) as T, stale: true };
    throw err;
  }
}
