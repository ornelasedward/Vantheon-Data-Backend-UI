import type { FastifyPluginAsync } from 'fastify';
import type { Config } from '../config';
import { symbolsRateLimit } from '../rate-limit';
import type { WatchlistsService } from '../services/watchlists';

export const watchlistRoutes: FastifyPluginAsync<{
  service: WatchlistsService;
  rateLimitPerMinute: number;
  trustProxy: Config['TRUST_PROXY'];
}> = async (app, { service, rateLimitPerMinute, trustProxy }) => {
  // Each request fans out to one market read per row, so it takes the symbols policy.
  const onRequest = app.rateLimit(symbolsRateLimit(rateLimitPerMinute, trustProxy));

  app.get('/default', { onRequest, config: { etag: true } }, async (_request, reply) => {
    const list = await service.getDefault();
    // Someone's own list: never stored by a shared cache (its market fields are cached upstream of here).
    reply.header('cache-control', 'private, no-store');
    return list;
  });
};
