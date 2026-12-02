import { describe, expect, it, vi } from 'vitest';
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
  it('evicts the least recently used entry past maxEntries', async () => {
    const store = new MemoryCacheStore(() => 0, { maxEntries: 2 });
    await store.set('a', 1, 60);
    await store.set('b', 2, 60);
    await store.get('a');
    await store.set('c', 3, 60);
    expect(await store.get('b')).toBeUndefined();
    expect(await store.get('a')).toBe(1);
    expect(await store.get('c')).toBe(3);
  });
});

// A loader whose answers resolve only when the test says so.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

// A promise settled before the deferred load resolves: true when it has already settled.
async function settled(p: Promise<unknown>) {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((r) => setTimeout(r, 0));
  return done;
}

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

  it('caps the last-good map: the least recently used key loses its stale fallback', async () => {
    let now = 0;
    const store = new MemoryCacheStore(() => now, { lastGoodMaxEntries: 2 });
    expect(store.lastGoodMaxEntries).toBe(2);
    for (const k of ['a', 'b', 'c']) await cached(store, k, 5, counter(k));
    now = 5_000;
    const fail = async () => {
      throw new Error('down');
    };
    await expect(cached(store, 'a', 5, fail)).rejects.toThrow('down');
    expect(await cached(store, 'c', 5, fail)).toEqual({ value: 'c', stale: true });
  });

  describe('stale-while-revalidate (ttl 5 s, grace 30 s)', () => {
    function rig() {
      const clock = { t: 0 };
      const now = () => clock.t;
      const store = new MemoryCacheStore(now);
      const opts = { graceSeconds: 30, now };
      return { clock, now, store, opts };
    }

    it('inside TTL makes no call', async () => {
      const { clock, store, opts } = rig();
      const load = counter('a');
      await cached(store, 'k', 5, load, opts);
      clock.t = 4_999;
      expect(await cached(store, 'k', 5, load, opts)).toEqual({ value: 'a', stale: false });
      expect(load.calls).toBe(1);
    });

    it('inside grace serves the old value and refreshes once', async () => {
      const { clock, store, opts } = rig();
      await cached(store, 'k', 5, counter('a'), opts);
      clock.t = 5_000;
      const next = deferred<string>();
      const load = Object.assign(() => (load.calls++, next.promise), { calls: 1 });
      const read = cached(store, 'k', 5, load, opts);
      expect(await settled(read)).toBe(true);
      expect(await read).toEqual({ value: 'a', stale: false });
      expect(load.calls).toBe(2);
      next.resolve('b');
      await vi.waitFor(async () => {
        clock.t = 5_001;
        expect(await cached(store, 'k', 5, load, opts)).toEqual({ value: 'b', stale: false });
      });
      expect(load.calls).toBe(2);
    });

    it('past grace the reader waits', async () => {
      const { clock, store, opts } = rig();
      await cached(store, 'k', 5, counter('a'), opts);
      clock.t = 35_000;
      const next = deferred<string>();
      const read = cached(store, 'k', 5, () => next.promise, opts);
      expect(await settled(read)).toBe(false);
      next.resolve('b');
      expect(await read).toEqual({ value: 'b', stale: false });
    });

    it('ten readers inside grace trigger one refresh', async () => {
      const { clock, store, opts } = rig();
      await cached(store, 'k', 5, counter('a'), opts);
      clock.t = 10_000;
      const next = deferred<string>();
      const load = Object.assign(() => (load.calls++, next.promise), { calls: 1 });
      const reads = await Promise.all(Array.from({ length: 10 }, () => cached(store, 'k', 5, load, opts)));
      expect(reads.every((r) => r.value === 'a' && !r.stale)).toBe(true);
      expect(load.calls).toBe(2);
      next.resolve('b');
    });

    it('failed background refresh keeps the old value and reports once', async () => {
      const { clock, store, now } = rig();
      const onRefreshError = vi.fn();
      const opts = { graceSeconds: 30, now, onRefreshError };
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        await cached(store, 'k', 5, counter('a'), opts);
        clock.t = 5_000;
        const fail = async () => {
          throw new Error('down');
        };
        expect(await cached(store, 'k', 5, fail, opts)).toEqual({ value: 'a', stale: false });
        await vi.waitFor(() => expect(onRefreshError).toHaveBeenCalledTimes(1));
        expect(onRefreshError).toHaveBeenCalledWith('k', expect.objectContaining({ message: 'down' }));
        // Still readable inside grace; past grace a failing load serves last-good as stale (as before).
        clock.t = 34_999;
        expect(await store.get('k')).toBeDefined();
        clock.t = 35_000;
        expect(await cached(store, 'k', 5, fail, opts)).toEqual({ value: 'a', stale: true });
        await new Promise((r) => setTimeout(r, 0));
        expect(unhandled).not.toHaveBeenCalled();
        expect(onRefreshError).toHaveBeenCalledTimes(1);
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('the store keeps an entry until its hard expiry (ttl + grace)', async () => {
      const { clock, store, opts } = rig();
      await cached(store, 'k', 5, counter('a'), opts);
      clock.t = 34_999;
      expect(await store.get('k')).toEqual({ value: 'a', freshUntil: 5_000 });
      clock.t = 35_000;
      expect(await store.get('k')).toBeUndefined();
    });
  });
});
