import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeAlpacaStream, TIMERS, waitFor, type FakeAlpacaStream } from './__fixtures__/alpaca/fake-stream';
import { createAlpacaStream, type AlpacaStream, type StreamState } from './alpaca-stream';

let fake: FakeAlpacaStream;
let stream: AlpacaStream | undefined;

beforeEach(async () => {
  fake = await fakeAlpacaStream();
  vi.useFakeTimers({ toFake: [...TIMERS.toFake] });
});
afterEach(async () => {
  stream?.close();
  stream = undefined;
  vi.useRealTimers();
  await fake.close();
});

// random 0 makes every backoff 0 unless a floor applies.
function open(opts: { keyId?: string; random?: () => number } = {}) {
  const s = createAlpacaStream({ url: fake.url, keyId: opts.keyId ?? 'k', secretKey: 's', random: opts.random ?? (() => 0) });
  const states: StreamState[] = [];
  const events: string[] = [];
  s.on('state', (st) => states.push(st));
  s.on('resynced', () => events.push('resynced'));
  stream = s;
  return { s, states, events };
}

describe('alpaca stream', () => {
  it('authenticates with both APCA headers and subscribes trades and bars', async () => {
    const { s, states } = open();
    const trades: unknown[] = [];
    s.on('trade', (t) => trades.push(t));
    s.setSymbols(['AAPL']);
    await waitFor(() => fake.messages.length === 1);
    expect(fake.handshakes[0]['apca-api-key-id']).toBe('k');
    expect(fake.handshakes[0]['apca-api-secret-key']).toBe('s');
    expect(fake.messages).toEqual([{ action: 'subscribe', trades: ['AAPL'], bars: ['AAPL'] }]);
    expect(states).toEqual(['connecting', 'live']);
    fake.trade('AAPL', 241.5, '2026-12-01T15:00:00.123456789Z', 10);
    await waitFor(() => trades.length === 1);
    expect(trades[0]).toEqual({ symbol: 'AAPL', price: 241.5, size: 10, at: '2026-12-01T15:00:00.123Z' });
  });

  it('does not connect while the set is empty', async () => {
    const { s } = open();
    s.setSymbols([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.handshakes).toHaveLength(0);
  });

  it('wrong key -> 402 -> auth-failed, and no reconnect within 60 s', async () => {
    const { s, states } = open({ keyId: 'wrong' });
    s.setSymbols(['AAPL']);
    await waitFor(() => states.includes('auth-failed'));
    await vi.advanceTimersByTimeAsync(60_000);
    s.setSymbols(['AAPL', 'NVDA']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.handshakes).toHaveLength(1);
    expect(s.state).toBe('auth-failed');
  });

  it('406 connection limit -> the next attempt is at least 30 s later', async () => {
    const { s } = open();
    fake.refuseNextConnection();
    s.setSymbols(['AAPL']);
    await waitFor(() => s.state === 'reconnecting');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fake.handshakes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitFor(() => s.state === 'live');
    expect(fake.handshakes).toHaveLength(2);
  });

  it('407 slow client -> reconnects', async () => {
    const { s } = open();
    s.setSymbols(['AAPL']);
    await waitFor(() => fake.messages.length === 1);
    fake.slowClient();
    await waitFor(() => s.state === 'reconnecting');
    await vi.advanceTimersByTimeAsync(0);
    await waitFor(() => s.state === 'live' && fake.handshakes.length === 2);
  });

  it('drop -> reconnect with jittered backoff, one subscribe with the full set, then resynced', async () => {
    const { s, events } = open({ random: () => 0.5 });
    s.setSymbols(['AAPL', 'NVDA']);
    await waitFor(() => fake.messages.length === 1);
    s.setSymbols(['AAPL', 'NVDA', 'TSLA']);
    await waitFor(() => fake.messages.length === 2);
    fake.drop();
    await waitFor(() => s.state === 'reconnecting');
    // attempt 0: 0.5 · min(30 s, 1 s) = 500 ms
    await vi.advanceTimersByTimeAsync(499);
    expect(fake.handshakes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitFor(() => events.length === 1);
    expect(fake.messages.slice(2)).toEqual([{ action: 'subscribe', trades: ['AAPL', 'NVDA', 'TSLA'], bars: ['AAPL', 'NVDA', 'TSLA'] }]);
    expect(events).toEqual(['resynced']);
  });

  it('diffs set changes into subscribe and unsubscribe, and closes 10 s after the set empties', async () => {
    const { s } = open();
    s.setSymbols(['AAPL', 'NVDA']);
    await waitFor(() => fake.messages.length === 1);
    s.setSymbols(['NVDA', 'TSLA']);
    await waitFor(() => fake.messages.length === 3);
    expect(fake.messages.slice(1)).toEqual([
      { action: 'unsubscribe', trades: ['AAPL'], bars: ['AAPL'] },
      { action: 'subscribe', trades: ['TSLA'], bars: ['TSLA'] },
    ]);
    s.setSymbols([]);
    await waitFor(() => fake.messages.length === 4);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fake.connections).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitFor(() => fake.connections === 0);
    expect(s.state).toBe('idle');
  });

  it('405 symbol limit -> rejected with the symbols of the refused subscribe', async () => {
    const { s } = open();
    const rejected: string[][] = [];
    s.on('rejected', (r) => rejected.push(r));
    s.setSymbols(['AAPL']);
    await waitFor(() => fake.messages.length === 1);
    fake.rejectNextSubscribe();
    s.setSymbols(['AAPL', 'NVDA']);
    await waitFor(() => rejected.length === 1);
    expect(rejected).toEqual([['NVDA']]);
    expect(s.state).toBe('live');
  });
});
