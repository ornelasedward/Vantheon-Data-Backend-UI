import type { FastifyError, FastifyInstance } from 'fastify';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    // Extra body fields beside code and message (e.g. retryAfterSeconds on 429).
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

// Thrown by a provider when its upstream fails; services map it to 502 <PROVIDER>_UPSTREAM,
// named by `provider` when set (the one that failed) or else by the service's provider.
export class UpstreamError extends Error {
  constructor(
    message: string,
    public provider?: string,
  ) {
    super(message);
  }
}

// Every non-2xx body is { code, message } (+ an ApiError's extra fields, + traceId on 500). No stack traces.
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError, request, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send({ code: err.code, message: err.message, ...err.extra });
    // Fastify's body parsing errors: malformed JSON, empty JSON body, unsupported content type, too large.
    if (err.code?.startsWith('FST_ERR_CTP_')) return reply.status(400).send({ code: 'INVALID_BODY', message: err.message });
    request.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ code: 'INTERNAL', message: 'Internal server error', traceId: request.id });
  });
  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({ code: 'NOT_FOUND', message: `Route ${request.method} ${request.url} not found` }),
  );
}
