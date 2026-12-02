import { describe, expect, it } from 'vitest';
import { INTRO_SEEN_KEY, introScript } from './launch-intro';

function run({ seen = false, reducedMotion = false, storageThrows = false } = {}) {
  const attrs: Record<string, string> = {};
  const store: Record<string, string> = seen ? { [INTRO_SEEN_KEY]: '1' } : {};
  const document = { documentElement: { setAttribute: (k: string, v: string) => (attrs[k] = v) } };
  const sessionStorage = {
    getItem: (k: string) => {
      if (storageThrows) throw new Error('SecurityError');
      return store[k] ?? null;
    },
    setItem: (k: string, v: string) => {
      if (storageThrows) throw new Error('SecurityError');
      store[k] = v;
    },
  };
  const matchMedia = (q: string) => ({ matches: reducedMotion && q === '(prefers-reduced-motion: reduce)' });
  new Function('document', 'sessionStorage', 'matchMedia', introScript)(document, sessionStorage, matchMedia);
  return { intro: attrs['data-intro'], store };
}

describe('introScript', () => {
  it('plays on the first visit and remembers it for the session', () => {
    const { intro, store } = run();
    expect(intro).toBeUndefined();
    expect(store[INTRO_SEEN_KEY]).toBe('1');
  });
  it('skips once the session has seen it', () => {
    expect(run({ seen: true }).intro).toBe('skip');
  });
  it('skips when reduced motion is set', () => {
    expect(run({ reducedMotion: true }).intro).toBe('skip');
  });
  it('skips when sessionStorage throws', () => {
    expect(run({ storageThrows: true }).intro).toBe('skip');
  });
});
