import { describe, expect, it } from 'vitest';
import { LruMap } from './lru';

describe('LruMap', () => {
  it('evicts the least recently used key past max', () => {
    const lru = new LruMap<string, number>(2);
    lru.set('a', 1);
    lru.set('b', 2);
    expect(lru.get('a')).toBe(1);
    lru.set('c', 3);
    expect(lru.has('b')).toBe(false);
    expect(lru.get('a')).toBe(1);
    expect(lru.get('c')).toBe(3);
    expect(lru.size).toBe(2);
  });
  it('setting an existing key refreshes it without growing', () => {
    const lru = new LruMap<string, number>(2);
    lru.set('a', 1);
    lru.set('b', 2);
    lru.set('a', 10);
    lru.set('c', 3);
    expect(lru.has('b')).toBe(false);
    expect(lru.get('a')).toBe(10);
    expect(lru.size).toBe(2);
  });
  it('deletes a key', () => {
    const lru = new LruMap<string, number>(2);
    lru.set('a', 1);
    expect(lru.delete('a')).toBe(true);
    expect(lru.get('a')).toBeUndefined();
    expect(lru.size).toBe(0);
  });
});
