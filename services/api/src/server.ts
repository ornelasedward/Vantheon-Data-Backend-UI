import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import Fastify from 'fastify';
import { MemoryCacheStore, type CacheStore } from './cache/store';
import { loadConfig, type Config } from './config';
import { registerErrorHandler } from './errors';
import { fixtureProvider, type MarketProvider } from './providers/fixture';
import { chatRoutes } from './routes/chat';
import { symbolRoutes } from './routes/symbols';
import { createChatService } from './services/chat';
import { createSymbolsService } from './services/symbols';

export async function buildApp(deps: { provider?: MarketProvider; store?: CacheStore; config?: Config } = {}) {
  const config = deps.config ?? loadConfig();
  // Vitest sets NODE_ENV=test; keep test output readable.
  const app = Fastify({ logger: { level: process.env.NODE_ENV === 'test' ? 'silent' : 'info' } });

  await app.register(cors, { origin: config.CORS_ORIGIN, credentials: false });
  registerErrorHandler(app);

  app.get('/health', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return { status: 'ok' };
  });
  await app.register(symbolRoutes, {
    prefix: '/api/symbols',
    service: createSymbolsService(deps.provider ?? fixtureProvider, deps.store ?? new MemoryCacheStore()),
  });
  await app.register(chatRoutes, { prefix: '/api/chat', service: createChatService() });

  return app;
}

// Listen only when run as the entry file (tsx), not when imported by tests.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  buildApp({ config })
    .then((app) => app.listen({ port: config.API_PORT }))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
