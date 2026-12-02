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

// Read-through: fresh hit -> value; miss -> one shared load per key; a failed load
// serves the last-good value as stale, or rethrows when there is none.
// `ttlSeconds` may be a function of the loaded value.
export async function cached<T>(
  store: CacheStore,
  key: string,
  ttlSeconds: number | ((value: T) => number),
  load: () => Promise<T>,
): Promise<{ value: T; stale: boolean }> {
  const { inflight, lastGood } = stateFor(store);
  const hit = await store.get<T>(key);
  if (hit !== undefined) {
    // A fresh hit counts as a use, so a hot key keeps its last-good value.
    lastGood.get(key);
    return { value: hit, stale: false };
  }

  let pending = inflight.get(key) as Promise<T> | undefined;
  if (!pending) {
    pending = (async () => {
      const value = await load();
      await store.set(key, value, typeof ttlSeconds === 'function' ? ttlSeconds(value) : ttlSeconds);
      lastGood.set(key, value);
      return value;
    })().finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }

  try {
    return { value: await pending, stale: false };
  } catch (err) {
    if (lastGood.has(key)) return { value: lastGood.get(key) as T, stale: true };
    throw err;
  }
}
