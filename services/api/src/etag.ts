import { createHash } from 'node:crypto';
import type { onSendAsyncHookHandler } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    // Route opt-in: { config: { etag: true } } tags a 200 JSON body and answers a matching If-None-Match with 304.
    etag?: boolean;
  }
}

// Weak tag of the serialised JSON body. Weak because compression changes the bytes, not the meaning.
export function etagOf(body: string | Buffer): string {
  return `W/"${createHash('sha1').update(body).digest('base64url')}"`;
}

const opaque = (tag: string) => (tag.startsWith('W/') ? tag.slice(2) : tag);

// RFC 9110 §13.1.2 weak comparison: '*', or any comma-separated tag, with or without W/; quotes required.
export function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const want = opaque(etag);
  return header.split(',').some((raw) => {
    const tag = raw.trim();
    return tag === '*' || (/^(W\/)?".*"$/.test(tag) && opaque(tag) === want);
  });
}

// Runs before @fastify/compress (registered after it), so it hashes the JSON string, not the stream.
// Only on opted-in GET/HEAD 200s; errors are never tagged. Never touches cache-control.
export const etagHook: onSendAsyncHookHandler = async (request, reply, payload) => {
  if (!request.routeOptions.config.etag) return payload;
  if (request.method !== 'GET' && request.method !== 'HEAD') return payload;
  if (reply.statusCode !== 200) return payload;
  if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
  const etag = etagOf(payload);
  reply.header('etag', etag);
  if (!ifNoneMatchHits(request.headers['if-none-match'], etag)) return payload;
  reply.code(304);
  return '';
};
