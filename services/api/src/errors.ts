import type { Socket } from 'node:net';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    // Extra body fields beside code and message (e.g. retryAfterSeconds on 429).
    public extra: Record<string, unknown> = {},
    // An expected failure (e.g. 'upstream' on a provider 502): sent as X-Intentional-Failure and
    // logged at warn, so it does not count as an alert.
    public intentionalFailure?: string,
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
// Logging happens here: 4xx at info, an intentional 5xx at warn, any other 5xx at error with
// alert: true and the traceId (the request id, a uuid).
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError, request, reply) => {
    if (err instanceof ApiError) {
      if (err.status < 500) request.log.info({ code: err.code }, err.message);
      else if (err.intentionalFailure) {
        request.log.warn({ code: err.code, intentionalFailure: err.intentionalFailure }, 'expected failure');
        reply.header('x-intentional-failure', err.intentionalFailure);
      } else request.log.error({ err, traceId: request.id, alert: true }, 'server error');
      return reply.status(err.status).send({ code: err.code, message: err.message, ...err.extra });
    }
    // Fastify's body parsing errors: malformed JSON, empty JSON body, unsupported content type, too large.
    if (err.code?.startsWith('FST_ERR_CTP_')) return clientError(request, reply, 400, 'INVALID_BODY', err.message);
    // Route schema validation: on the body, or on params/query/headers.
    if (err.validation) {
      const code = err.validationContext === 'body' ? 'INVALID_BODY' : 'INVALID_REQUEST';
      return clientError(request, reply, 400, code, err.message);
    }
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return clientError(request, reply, err.statusCode, 'INVALID_REQUEST', err.message);
    }
    request.log.error({ err, traceId: request.id, alert: true }, 'server error');
    return reply.status(500).send({ code: 'INTERNAL', message: 'Internal server error', traceId: request.id });
  });
  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({ code: 'NOT_FOUND', message: `Route ${request.method} ${request.url} not found` }),
  );
}

function clientError(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
  request.log.info({ code }, message);
  return reply.status(status).send({ code, message });
}

// Fastify's router errors before a route runs (Fastify option frameworkErrors): a URL that doesn't
// decode (FST_ERR_BAD_URL), a too-long param, a failed async constraint.
export function frameworkErrors(err: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  if (err.code === 'FST_ERR_BAD_URL') clientError(request, reply, 400, 'BAD_URL', err.message);
  else clientError(request, reply, err.statusCode ?? 400, 'INVALID_REQUEST', err.message);
}

// Malformed HTTP on the socket (Fastify option clientErrorHandler): there is no request, so a raw
// response, then close. Same statuses as Fastify's default handler, in our { code, message } shape.
export function clientErrorHandler(err: Error & { code?: string }, socket: Socket): void {
  if (err.code === 'ECONNRESET' || socket.destroyed) return;
  const [status, code, message] =
    err.code === 'ERR_HTTP_REQUEST_TIMEOUT'
      ? ['408 Request Timeout', 'REQUEST_TIMEOUT', 'Client timeout']
      : err.code === 'HPE_HEADER_OVERFLOW'
        ? ['431 Request Header Fields Too Large', 'HEADERS_TOO_LARGE', 'Exceeded maximum allowed HTTP header size']
        : ['400 Bad Request', 'BAD_REQUEST', 'Malformed HTTP request'];
  const body = JSON.stringify({ code, message });
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${body}`,
    );
  }
  socket.destroy(err);
}
