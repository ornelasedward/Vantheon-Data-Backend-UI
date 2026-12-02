import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { Config } from './config';

// The visitor's address for per-IP rate limits, by TRUST_PROXY mode (the visitor address our proxy saw):
// - cloudflare: CF-Connecting-IP only (set by Cloudflare), else the socket address.
// - nginx: X-Real-IP (set by our nginx), else the LAST X-Forwarded-For entry (the hop nginx appended),
//   else the socket address.
// - off: the socket address; forwarding headers are ignored.
// The first X-Forwarded-For entry is client-controlled, so no mode reads it. A header value that doesn't
// parse as an IP falls through to the next source.
export function clientIp(request: FastifyRequest, trustProxy: Config['TRUST_PROXY']): string {
  const peer = normalise(request.ip);
  if (trustProxy === 'cloudflare') return parse(header(request, 'cf-connecting-ip')) ?? peer;
  if (trustProxy === 'nginx') {
    return parse(header(request, 'x-real-ip')) ?? parse(header(request, 'x-forwarded-for')?.split(',').at(-1)) ?? peer;
  }
  return peer;
}

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function parse(value: string | undefined): string | undefined {
  const ip = value?.trim();
  return ip && isIP(ip) ? normalise(ip) : undefined;
}

// IPv4-mapped IPv6 (::ffff:1.2.3.4) is the IPv4 address.
function normalise(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return mapped ? mapped[1] : ip.toLowerCase();
}
