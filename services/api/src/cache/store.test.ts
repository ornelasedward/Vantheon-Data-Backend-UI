import { describe, expect, it } from 'vitest';
import { cached, MemoryCacheStore } from './store';

function counter(value = 'v') {
  const load = async () => {
    load.calls++;
    return value;
  };
  load.calls = 0;
  return load;
}

describe('MemoryCacheStore', () => {
  it('returns a value until its TTL passes', async () => {
    let now = 0;
    const store = new MemoryCacheStore(() => now);
    await store.set('k', 1, 5);
    now = 4_999;
    expect(await store.get('k')).toBe(1);
    now = 5_000;
    expect(await store.get('k')).toBeUndefined();
  });
});

describe('cached', () => {
  it('loads once for two reads inside the TTL', async () => {
    const store = new MemoryCacheStore(() => 0);
    const load = counter();
    await cached(store, 'k', 5, load);
    expect(await cached(store, 'k', 5, load)).toEqual({ value: 'v', stale: false });
    expect(load.calls).toBe(1);
  });

  it('shares one load across 10 concurrent misses', async () => {
    const store = new MemoryCacheStore(() => 0);
    const load = counter();
    const results = await Promise.all(Array.from({ length: 10 }, () => cached(store, 'k', 5, load)));
    expect(load.calls).toBe(1);
    expect(results.every((r) => r.value === 'v')).toBe(true);
  });

  it('loads again after the TTL', async () => {
    let now = 0;
    const store = new MemoryCacheStore(() => now);
    const load = counter();
    await cached(store, 'k', 5, load);
    now = 5_000;
    await cached(store, 'k', 5, load);
    expect(load.calls).toBe(2);
  });

  it('takes the TTL from the loaded value when given a function', async () => {
    let now = 0;
    const store = new MemoryCacheStore(() => now);
    const load = counter('long');
    const ttl = (value: string) => (value === 'long' ? 60 : 5);
    await cached(store, 'k', ttl, load);
    now = 59_999;
    await cached(store, 'k', ttl, load);
    expect(load.calls).toBe(1);
    now = 60_000;
    await cached(store, 'k', ttl, load);
    expect(load.calls).toBe(2);
  });

  it('serves the last-good value as stale when a load fails, and rethrows without one', async () => {
    let now = 0;
    const store = new MemoryCacheStore(() => now);
    await cached(store, 'k', 5, counter('good'));
    now = 5_000;
    const fail = async () => {
      throw new Error('down');
    };
    expect(await cached(store, 'k', 5, fail)).toEqual({ value: 'good', stale: true });
    await expect(cached(store, 'other', 5, fail)).rejects.toThrow('down');
  });
});
