import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { MemoryCacheStore, type CacheStore } from './cache/store';
import { loadConfig, type Config } from './config';
import { openDatabase, resolveDatabasePath } from './db/client';
import { checkSchema, migrate } from './db/migrate';
import { clientErrorHandler, frameworkErrors, registerErrorHandler } from './errors';
import { etagHook } from './etag';
import { createAlpacaAssetsProvider, createAlpacaProvider } from './providers/alpaca';
import { createAlpacaStream, type AlpacaStream } from './providers/alpaca-stream';
import { fixtureProvider, type AssetsProvider, type MarketProvider } from './providers/fixture';
import { createRouterProvider } from './providers/router';
import { createUpstreamCounter } from './providers/upstream-calls';
import { chatRoutes } from './routes/chat';
import { conversationRoutes } from './routes/conversations';
import { marketHubRoutes } from './routes/market-hub';
import { symbolRoutes } from './routes/symbols';
import { watchlistRoutes } from './routes/watchlists';
import { createChatService } from './services/chat';
import { createConversationsService } from './services/conversations';
import { createLiveService } from './services/live';
import { createDailyBarsService } from './services/daily-bars';
import { createSymbolsService } from './services/symbols';
import { createWatchlistsService } from './services/watchlists';
import { createUniverseService } from './services/universe';

type UpstreamCounter = ReturnType<typeof createUpstreamCounter>;

// Live Alpaca (IEX) for stocks when both keys are set, crypto stays on fixtures; otherwise fixtures only.
// Every Alpaca HTTP call is logged with a running count ("upstream call", upstreamCalls).
// `nameOf`: company names from the asset list.
function pickProvider(
  app: FastifyInstance,
  config: Config,
  now: () => Date,
  counter: UpstreamCounter,
  nameOf: (symbol: string) => string | undefined,
  fetchFn?: typeof fetch,
): MarketProvider {
  const { ALPACA_API_KEY_ID: keyId, ALPACA_API_SECRET_KEY: secretKey } = config;
  if (!keyId || !secretKey) {
    app.log.info('market data: fixture (no Alpaca keys)');
    return fixtureProvider;
  }
  app.log.info('market data: alpaca-iex');
  return createRouterProvider(
    createAlpacaProvider({ keyId, secretKey, fetch: fetchFn, now, nameOf, log: app.log, onCall: (path) => counter.record('alpaca', path) }),
  );
}

// Alpaca's tradable US equity list (Trading API, read-only) when both keys are set; otherwise chat
// resolves the fixtures only.
function pickAssets(
  app: FastifyInstance,
  config: Config,
  now: () => Date,
  counter: UpstreamCounter,
  fetchFn?: typeof fetch,
): AssetsProvider | null {
  const { ALPACA_API_KEY_ID: keyId, ALPACA_API_SECRET_KEY: secretKey } = config;
  if (!keyId || !secretKey) return null;
  app.log.info(`asset list: ${config.ALPACA_TRADING_URL}`);
  return createAlpacaAssetsProvider({
    keyId,
    secretKey,
    baseUrl: config.ALPACA_TRADING_URL,
    fetch: fetchFn,
    now,
    log: app.log,
    onCall: (path) => counter.record('alpaca', path),
  });
}

// One Alpaca market-data socket per process, only with both keys (crypto is never streamed).
// The test feed (path /v2/test) carries FAKEPACA at any hour.
function pickStream(app: FastifyInstance, config: Config): AlpacaStream | null {
  const { ALPACA_API_KEY_ID: keyId, ALPACA_API_SECRET_KEY: secretKey } = config;
  if (!keyId || !secretKey) return null;
  app.log.info(`live prices: ${config.ALPACA_STREAM_URL}`);
  return createAlpacaStream({ url: config.ALPACA_STREAM_URL, keyId, secretKey, log: app.log });
}

const isTestFeed = (url: string) => new URL(url).pathname === '/v2/test';

export async function buildApp(
  deps: {
    provider?: MarketProvider;
    // Tests: Alpaca's HTTP (market data and the asset list) when the config has keys.
    fetch?: typeof fetch;
    store?: CacheStore;
    config?: Config;
    now?: () => Date;
    db?: DatabaseSync;
    // Tests: a stream pointed at a fake Alpaca server; null = no keys.
    stream?: AlpacaStream | null;
    // Tests: receives the log lines (info and up) as JSON strings.
    logStream?: { write(line: string): void };
  } = {},
) {
  const config = deps.config ?? loadConfig();
  const now = deps.now ?? (() => new Date());
  // Vitest sets NODE_ENV=test; keep test output readable unless a test captures the logs.
  const logger = deps.logStream
    ? { level: 'info', stream: deps.logStream }
    : { level: process.env.NODE_ENV === 'test' ? 'silent' : 'info' };
  // Request ids are uuids (the 500 traceId), unique across restarts; frameworkErrors and
  // clientErrorHandler keep bad URLs and malformed HTTP in the { code, message } shape.
  const app = Fastify({ logger, genReqId: () => randomUUID(), frameworkErrors, clientErrorHandler });

  // Migrations (dev only; deployed environments hand-run them) and the table check run before any
  // route is registered: a failure rejects buildApp, so the process exits 1.
  // An injected db belongs to the caller; one opened here is closed with the app.
  const db = deps.db ?? openDatabase(config.DATABASE_PATH);
  if (!deps.db) app.addHook('onClose', async () => db.close());
  try {
    const { total } = migrate(db);
    checkSchema(db, ['conversations', 'messages', 'daily_bars', 'daily_bar_spans', 'watchlists', 'watchlist_items', 'schema_migrations']);
    app.log.info(`database: ${deps.db ? 'injected' : resolveDatabasePath(config.DATABASE_PATH)} (${total} migrations)`);
  } catch (err) {
    await app.close();
    throw err;
  }

  await app.register(cors, { origin: config.CORS_ORIGIN, credentials: false });
  registerErrorHandler(app);
  // Root onSend hooks run in registration order: the ETag hashes the JSON before compress streams it.
  app.addHook('onSend', etagHook);
  await app.register(compress, { global: true, threshold: 1024, encodings: ['br', 'gzip'] });
  // Off by default; routes opt in with config.rateLimit (/api/symbols/* and /api/watchlists/*).
  await app.register(rateLimit, { global: false });
  // Browser messages are tiny ({ action, symbol }); anything over 1 KB closes the socket.
  await app.register(websocket, { options: { maxPayload: 1024 } });

  app.get('/health', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return { status: 'ok' };
  });
  const store =
    deps.store ??
    new MemoryCacheStore(Date.now, { maxEntries: config.CACHE_MAX_ENTRIES, lastGoodMaxEntries: config.LAST_GOOD_MAX_ENTRIES });
  const counter = createUpstreamCounter(app.log);
  const universe = createUniverseService(
    pickAssets(app, config, now, counter, deps.fetch),
    store,
    app.log,
    () => now().getTime(),
  );
  // Fire-and-forget: the first chat message waits on the same load (single-flight) if it is still running.
  void universe.warm();
  const provider = deps.provider ?? pickProvider(app, config, now, counter, universe.nameOf, deps.fetch);
  // Closed daily bars persist in SQLite when the provider has history (Alpaca equities); fixtures stay in memory.
  const symbols = createSymbolsService(
    provider,
    store,
    now,
    provider.dailyHistory && createDailyBarsService(db, provider.dailyHistory, now),
    app.log,
  );
  await app.register(symbolRoutes, {
    prefix: '/api/symbols',
    service: symbols,
    rateLimitPerMinute: config.RATE_LIMIT_SYMBOLS_PER_MINUTE,
    trustProxy: config.TRUST_PROXY,
  });
  const testFeed = isTestFeed(config.ALPACA_STREAM_URL);
  const live = createLiveService({
    stream: deps.stream === undefined ? pickStream(app, config) : deps.stream,
    symbols,
    now,
    maxSymbols: config.ALPACA_STREAM_MAX_SYMBOLS,
    alwaysOpen: testFeed,
    source: testFeed ? 'alpaca-test' : 'alpaca-iex',
    log: app.log,
  });
  app.addHook('onClose', async () => live.close());
  await app.register(marketHubRoutes, { prefix: '/hubs', live, corsOrigin: config.CORS_ORIGIN });
  const conversations = createConversationsService(db, now, app.log);
  await app.register(chatRoutes, {
    prefix: '/api/chat',
    service: createChatService(symbols, universe, { fixtureMode: provider.name === fixtureProvider.name }),
    conversations,
  });
  await app.register(conversationRoutes, { prefix: '/api/conversations', service: conversations });
  await app.register(watchlistRoutes, {
    prefix: '/api/watchlists',
    service: createWatchlistsService(db, symbols, app.log),
    rateLimitPerMinute: config.RATE_LIMIT_SYMBOLS_PER_MINUTE,
    trustProxy: config.TRUST_PROXY,
  });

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
