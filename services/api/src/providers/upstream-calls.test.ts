import { describe, expect, it } from 'vitest';
import { createUpstreamCounter } from './upstream-calls';

describe('createUpstreamCounter', () => {
  it('logs a running total per provider', () => {
    const lines: { obj: object; msg: string }[] = [];
    const counter = createUpstreamCounter({ info: (obj, msg) => lines.push({ obj, msg }) });
    counter.record('alpaca', '/v2/stocks/snapshots');
    counter.record('other', '/x');
    counter.record('alpaca', '/v2/stocks/bars');
    counter.record('alpaca', '/v2/stocks/bars');
    expect(lines.filter((l) => (l.obj as { provider: string }).provider === 'alpaca').map((l) => l.obj)).toEqual([
      { provider: 'alpaca', path: '/v2/stocks/snapshots', upstreamCalls: 1 },
      { provider: 'alpaca', path: '/v2/stocks/bars', upstreamCalls: 2 },
      { provider: 'alpaca', path: '/v2/stocks/bars', upstreamCalls: 3 },
    ]);
    expect(lines.every((l) => l.msg === 'upstream call')).toBe(true);
    expect(counter.count('alpaca')).toBe(3);
    expect(counter.count('other')).toBe(1);
    expect(counter.count('none')).toBe(0);
  });
});
