import { Range } from '@/lib/candles';
import { getSymbolView } from '@/lib/symbol-view';

export async function GET(req: Request, { params }: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await params;
  const range = Range.safeParse(new URL(req.url).searchParams.get('range') ?? '1M');
  if (!range.success) return Response.json({ error: 'range must be one of 1D, 1W, 1M, 1Y' }, { status: 400 });
  const view = getSymbolView(symbol, range.data);
  if (!view) return Response.json({ error: `unknown symbol ${symbol}` }, { status: 404 });
  return Response.json(view);
}
