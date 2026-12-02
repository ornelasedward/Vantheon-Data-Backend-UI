import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { MemoryCacheStore, type CacheStore } from './cache/store';
import { loadConfig, type Config } from './config';
import { registerErrorHandler } from './errors';
import { createAlpacaProvider } from './providers/alpaca';
import { fixtureProvider, type MarketProvider } from './providers/fixture';
import { createRouterProvider } from './providers/router';
import { createUpstreamCounter } from './providers/upstream-calls';
import { chatRoutes } from './routes/chat';
import { symbolRoutes } from './routes/symbols';
import { createChatService } from './services/chat';
import { createSymbolsService } from './services/symbols';

// Live Alpaca (IEX) for stocks when both keys are set, crypto stays on fixtures; otherwise fixtures only.
// Every Alpaca HTTP call is logged with a running count ("upstream call", upstreamCalls).
function pickProvider(app: FastifyInstance, config: Config, now: () => Date): MarketProvider {
  const { ALPACA_API_KEY_ID: keyId, ALPACA_API_SECRET_KEY: secretKey } = config;
  if (!keyId || !secretKey) {
    app.log.info('market data: fixture (no Alpaca keys)');
    return fixtureProvider;
  }
  app.log.info('market data: alpaca-iex');
  const counter = createUpstreamCounter(app.log);
  return createRouterProvider(
    createAlpacaProvider({ keyId, secretKey, now, onCall: (path) => counter.record('alpaca', path) }),
  );
}

export async function buildApp(
  deps: { provider?: MarketProvider; store?: CacheStore; config?: Config; now?: () => Date } = {},
) {
  const config = deps.config ?? loadConfig();
  const now = deps.now ?? (() => new Date());
  // Vitest sets NODE_ENV=test; keep test output readable.
  const app = Fastify({ logger: { level: process.env.NODE_ENV === 'test' ? 'silent' : 'info' } });

  await app.register(cors, { origin: config.CORS_ORIGIN, credentials: false });
  registerErrorHandler(app);

  app.get('/health', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return { status: 'ok' };
  });
  const symbols = createSymbolsService(
    deps.provider ?? pickProvider(app, config, now),
    deps.store ?? new MemoryCacheStore(),
    now,
  );
  await app.register(symbolRoutes, { prefix: '/api/symbols', service: symbols });
  await app.register(chatRoutes, { prefix: '/api/chat', service: createChatService(symbols) });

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
