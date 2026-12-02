import { describe, expect, it } from 'vitest';
import { etagOf, ifNoneMatchHits } from './etag';

describe('etagOf', () => {
  it('is a weak tag, the same for a string and its bytes, different for another body', () => {
    const tag = etagOf('{"a":1}');
    expect(tag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(etagOf(Buffer.from('{"a":1}'))).toBe(tag);
    expect(etagOf('{"a":2}')).not.toBe(tag);
  });
});

describe('ifNoneMatchHits', () => {
  const tag = etagOf('{"a":1}');
  const strong = tag.slice(2);

  it('misses with no header or another tag', () => {
    expect(ifNoneMatchHits(undefined, tag)).toBe(false);
    expect(ifNoneMatchHits('', tag)).toBe(false);
    expect(ifNoneMatchHits('W/"other"', tag)).toBe(false);
  });
  it('hits on the same tag, weak or strong (weak comparison)', () => {
    expect(ifNoneMatchHits(tag, tag)).toBe(true);
    expect(ifNoneMatchHits(strong, tag)).toBe(true);
  });
  it('hits on * and on any tag in a comma list', () => {
    expect(ifNoneMatchHits('*', tag)).toBe(true);
    expect(ifNoneMatchHits(`W/"x", ${tag} ,"y"`, tag)).toBe(true);
  });
  it('requires quotes', () => {
    expect(ifNoneMatchHits(strong.slice(1, -1), tag)).toBe(false);
  });
});
