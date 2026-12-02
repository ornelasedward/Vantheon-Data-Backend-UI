import { describe, expect, it } from 'vitest';
import assets from '@/services/api/src/providers/__fixtures__/alpaca/assets.json';
import { buildIndex, displayName, fixtureIndex, resolveIn } from './resolve';

// The fake list as the Alpaca provider returns it: tradable, not OTC.
const index = buildIndex(assets.filter((a) => a.tradable && a.exchange !== 'OTC'));
const symbolOf = (message: string) => {
  const found = resolveIn(index, message);
  return found?.kind === 'symbol' ? found.symbol : found;
};

describe('resolveIn', () => {
  it('takes a caps symbol and a cashtag', () => {
    expect(resolveIn(index, 'AMD')).toEqual({ kind: 'symbol', symbol: 'AMD', name: 'Advanced Micro Devices, Inc.' });
    expect(symbolOf('$PLTR')).toBe('PLTR');
    expect(symbolOf('how is $pltr doing')).toBe('PLTR');
    expect(symbolOf('$BRK.B')).toBe('BRK.B');
  });
  it('matches company names, aliases first', () => {
    expect(symbolOf('how is costco doing')).toBe('COST');
    expect(symbolOf('what about apple')).toBe('AAPL');
    expect(symbolOf('advanced micro devices')).toBe('AMD');
    expect(symbolOf('tell me about walmart')).toBe('WMT');
  });
  it('finds nothing in an ordinary sentence', () => {
    expect(resolveIn(index, 'is it a good day')).toBeNull();
    expect(resolveIn(index, 'it is on sale')).toBeNull();
    expect(resolveIn(index, 'A good day')).toBeNull();
    expect(resolveIn(index, 'should I buy now')).toBeNull();
  });
  it('takes common-word tickers in caps or as a cashtag', () => {
    expect(symbolOf('is IT up')).toBe('IT');
    expect(symbolOf('is ON up')).toBe('ON');
    expect(symbolOf('$A')).toBe('A');
    expect(symbolOf('F')).toBe('F');
  });
  it('answers unknown for a cashtag miss or a lone caps token', () => {
    expect(resolveIn(index, 'ZZZZ')).toEqual({ kind: 'unknown', token: 'ZZZZ' });
    expect(resolveIn(index, 'how is $zzzz')).toEqual({ kind: 'unknown', token: 'ZZZZ' });
    expect(resolveIn(index, 'is OK good')).toBeNull();
  });
  it('keeps crypto on the fixtures and lowercase fixture symbols working', () => {
    expect(resolveIn(index, 'BTC')).toEqual({ kind: 'symbol', symbol: 'BTC', name: 'Bitcoin' });
    expect(symbolOf('bitcoin')).toBe('BTC');
    expect(symbolOf('how is nvda')).toBe('NVDA');
  });
  it('never resolves OTC or non-tradable rows', () => {
    expect(resolveIn(index, 'OTCX')).toEqual({ kind: 'unknown', token: 'OTCX' });
    expect(resolveIn(index, '$HALT')).toEqual({ kind: 'unknown', token: 'HALT' });
    expect(resolveIn(index, 'how is haltedco')).toBeNull();
  });
  it('resolves only the fixtures from the fixture index', () => {
    expect(resolveIn(fixtureIndex(), 'how is NVDA doing?')).toEqual({ kind: 'symbol', symbol: 'NVDA', name: 'NVIDIA Corp.' });
    expect(resolveIn(fixtureIndex(), 'how is AMD doing')).toBeNull();
  });
});

describe('displayName', () => {
  it('strips the share-class wording', () => {
    expect(displayName('Advanced Micro Devices, Inc. Common Stock')).toBe('Advanced Micro Devices, Inc.');
    expect(displayName('Palantir Technologies Inc. Class A Common Stock')).toBe('Palantir Technologies Inc.');
    expect(displayName('Taiwan Semiconductor Manufacturing Company Ltd. American Depositary Shares')).toBe(
      'Taiwan Semiconductor Manufacturing Company Ltd.',
    );
    expect(displayName('Good Times Restaurants Inc.')).toBe('Good Times Restaurants Inc.');
  });
});
