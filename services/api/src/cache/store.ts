export interface CacheStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
}

// In-memory store; Redis replaces it later behind the same interface.
export class MemoryCacheStore implements CacheStore {
  private entries = new Map<string, { value: unknown; expiresAt: number }>();

  constructor(private now: () => number = Date.now) {}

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

// Per-store in-process state: in-flight loads (single-flight) and last-good values (lost on restart).
const state = new WeakMap<CacheStore, { inflight: Map<string, Promise<unknown>>; lastGood: Map<string, unknown> }>();

function stateFor(store: CacheStore) {
  let s = state.get(store);
  if (!s) state.set(store, (s = { inflight: new Map(), lastGood: new Map() }));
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
  const hit = await store.get<T>(key);
  if (hit !== undefined) return { value: hit, stale: false };

  const { inflight, lastGood } = stateFor(store);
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
