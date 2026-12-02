import type { RateLimitOptions } from '@fastify/rate-limit';
import { clientIp } from './client-ip';
import type { Config } from './config';
import { ApiError } from './errors';

// The one named inbound policy for /api/symbols/*: fixed 1-minute window per client IP, no queue.
// Keyed by the visitor's IP (clientIp): the address our proxy saw, per the TRUST_PROXY mode.
export const SYMBOLS_POLICY = 'symbols-per-ip';

export function symbolsRateLimit(perMinute: number, trustProxy: Config['TRUST_PROXY']): RateLimitOptions {
  return {
    max: perMinute,
    timeWindow: 60_000,
    // Named in the key (not groupId: the plugin only reads that from a route's config.rateLimit).
    keyGenerator: (request) => `${SYMBOLS_POLICY}:${clientIp(request, trustProxy)}`,
    // The plugin sets Retry-After from the same ttl; the error handler sends the body.
    errorResponseBuilder: (_request, context) =>
      new ApiError(429, 'RATE_LIMITED', `Too many requests; limit is ${perMinute} per minute`, {
        retryAfterSeconds: Math.ceil(context.ttl / 1000),
      }),
  };
}
