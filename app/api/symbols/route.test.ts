import { describe, expect, it } from 'vitest';
import { GET as getView } from './[symbol]/route';
import { GET as getBars } from './[symbol]/bars/route';
import { Candle } from '@/lib/candles';
import { SymbolView } from '@/lib/symbol-view';

const ctx = (symbol: string) => ({ params: Promise.resolve({ symbol }) });

describe('GET /api/symbols/[symbol]', () => {
  it('returns a schema-valid view for a known symbol', async () => {
    const res = await getView(new Request('http://test/api/symbols/NVDA?range=1M'), ctx('NVDA'));
    expect(res.status).toBe(200);
    const view = SymbolView.parse(await res.json());
    expect(view.range).toBe('1M');
  });
  it('defaults the range to 1M', async () => {
    const res = await getView(new Request('http://test/api/symbols/NVDA'), ctx('NVDA'));
    expect((await res.json()).range).toBe('1M');
  });
  it('rejects a bad range with 400', async () => {
    const res = await getView(new Request('http://test/api/symbols/NVDA?range=5Y'), ctx('NVDA'));
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error');
  });
  it('returns 404 for an unknown symbol', async () => {
    const res = await getView(new Request('http://test/api/symbols/ZZZZ'), ctx('ZZZZ'));
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty('error');
  });
});

describe('GET /api/symbols/[symbol]/bars', () => {
  it('returns the bars for a range', async () => {
    const res = await getBars(new Request('http://test/api/symbols/NVDA/bars?range=1W'), ctx('NVDA'));
    expect(res.status).toBe(200);
    const bars = Candle.array().parse(await res.json());
    expect(bars).toHaveLength(168);
  });
  it('rejects a bad range with 400 and an unknown symbol with 404', async () => {
    expect((await getBars(new Request('http://test/api/symbols/NVDA/bars?range=5Y'), ctx('NVDA'))).status).toBe(400);
    expect((await getBars(new Request('http://test/api/symbols/ZZZZ/bars?range=1W'), ctx('ZZZZ'))).status).toBe(404);
  });
});
