import type { FastifyPluginAsync } from 'fastify';
import type { WebSocket } from 'ws';
import { HubEnvelope, HubRequest } from '@/lib/live/envelope';
import type { LiveService } from '../services/live';

// Symbols one browser connection may watch at once.
export const MAX_SYMBOLS_PER_CONNECTION = 10;

// GET /hubs/market (websocket): the browser subscribes per symbol and receives HubEnvelope frames.
// Anonymous and public (market data only); the Origin must be the web app's (CORS_ORIGIN).
export const marketHubRoutes: FastifyPluginAsync<{ live: LiveService; corsOrigin: string }> = async (app, { live, corsOrigin }) => {
  app.get('/market', { websocket: true }, (socket: WebSocket, request) => {
    if (request.headers.origin !== corsOrigin) {
      request.log.info({ origin: request.headers.origin }, 'market hub: origin not allowed');
      socket.close(1008, 'Origin not allowed');
      return;
    }
    const watching = new Map<string, () => void>();
    const send = (e: HubEnvelope) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(e));
    };
    const fail = (code: string, message: string) => send({ kind: 'error', code, message });

    socket.on('message', (data) => {
      let body: unknown;
      try {
        body = JSON.parse(String(data));
      } catch {
        return fail('INVALID_MESSAGE', 'message must be JSON');
      }
      const parsed = HubRequest.safeParse(body);
      if (!parsed.success) {
        return fail('INVALID_MESSAGE', 'expected { action: "subscribe" | "unsubscribe", symbol } with a 1-12 character symbol');
      }
      const { action, symbol } = parsed.data;
      if (action === 'unsubscribe') {
        watching.get(symbol)?.();
        watching.delete(symbol);
        return;
      }
      if (watching.has(symbol)) return;
      if (watching.size >= MAX_SYMBOLS_PER_CONNECTION) {
        return fail('TOO_MANY_SYMBOLS', `at most ${MAX_SYMBOLS_PER_CONNECTION} symbols per connection`);
      }
      watching.set(symbol, live.watch(symbol, send));
    });
    socket.on('close', () => {
      watching.forEach((unwatch) => unwatch());
      watching.clear();
    });
  });
};
