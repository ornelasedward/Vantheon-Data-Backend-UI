import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Range } from '@/lib/candles';
import type { Config } from '../config';
import { ApiError } from '../errors';
import { symbolsRateLimit } from '../rate-limit';
import type { SymbolsService } from '../services/symbols';

const Params = z.object({
  symbol: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.string().regex(/^[A-Z][A-Z0-9.\-]{0,11}$/)),
});
const Query = z.object({ range: Range.default('1M') });

const BARS_CACHE: Record<Range, string> = {
  '1D': 'public, s-maxage=60, stale-while-revalidate=300',
  '1W': 'public, s-maxage=300, stale-while-revalidate=3600',
  '1M': 'public, s-maxage=300, stale-while-revalidate=3600',
  '3M': 'public, s-maxage=300, stale-while-revalidate=3600',
  YTD: 'public, s-maxage=300, stale-while-revalidate=3600',
  '1Y': 'public, s-maxage=300, stale-while-revalidate=3600',
};

function parse(request: FastifyRequest) {
  const params = Params.safeParse(request.params);
  if (!params.success) throw new ApiError(400, 'INVALID_SYMBOL', 'symbol must be 1-12 letters, digits, "." or "-"');
  const query = Query.safeParse(request.query);
  if (!query.success) throw new ApiError(400, 'INVALID_RANGE', `range must be one of ${Range.options.join(', ')}`);
  return { symbol: params.data.symbol, range: query.data.range };
}

export const symbolRoutes: FastifyPluginAsync<{
  service: SymbolsService;
  rateLimitPerMinute: number;
  trustProxy: Config['TRUST_PROXY'];
}> = async (app, { service, rateLimitPerMinute, trustProxy }) => {
  // One limiter for both routes, so they share one bucket per IP. (A per-route config.rateLimit gets
  // its own store in @fastify/rate-limit, so groupId alone would not join the two routes.)
  const onRequest = app.rateLimit(symbolsRateLimit(rateLimitPerMinute, trustProxy));

  app.get('/:symbol', { onRequest, config: { etag: true } }, async (request, reply) => {
    const { symbol, range } = parse(request);
    const view = await service.getView(symbol, range);
    reply.header('cache-control', 'public, s-maxage=5, stale-while-revalidate=30');
    return view;
  });

  app.get('/:symbol/bars', { onRequest, config: { etag: true } }, async (request, reply) => {
    const { symbol, range } = parse(request);
    const bars = await service.getBars(symbol, range);
    reply.header('cache-control', BARS_CACHE[range]);
    return bars;
  });
};
