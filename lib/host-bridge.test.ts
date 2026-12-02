import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge, hostBridge } from './host-bridge';

const g = globalThis as { window?: unknown };
afterEach(() => {
  delete g.window;
});

describe('hostBridge', () => {
  it('is unavailable in a plain browser and send does nothing', () => {
    g.window = {};
    const bridge = hostBridge();
    expect(bridge.available).toBe(false);
    expect(() => bridge.send({ type: 'collapse' })).not.toThrow();
  });

  it('is unavailable with no window (server render)', () => {
    expect(hostBridge().available).toBe(false);
  });

  it('posts to the native handler when the host provides one', () => {
    const posted: unknown[] = [];
    g.window = { webkit: { messageHandlers: { marketChat: { postMessage: (m: unknown) => posted.push(m) } } } };
    const bridge = hostBridge();
    expect(bridge.available).toBe(true);
    bridge.send({ type: 'close' });
    expect(posted).toEqual([{ type: 'close' }]);
  });
});

describe('createFakeBridge', () => {
  it('records what the screen sends', () => {
    const bridge = createFakeBridge();
    bridge.send({ type: 'collapse' });
    expect(bridge.available).toBe(true);
    expect(bridge.sent).toEqual([{ type: 'collapse' }]);
  });
});
