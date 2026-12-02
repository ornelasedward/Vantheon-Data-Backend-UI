import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';

// The visitor's address for per-IP rate limits. With trustProxy set and the TCP peer a local proxy
// (loopback or private: cloudflared, nginx in Docker), CF-Connecting-IP wins, then the first
// X-Forwarded-For entry; a header that doesn't parse falls through. Otherwise the peer itself.
// The first X-Forwarded-For entry is client-controlled when the proxy appends: behind Cloudflare
// CF-Connecting-IP is always set, so that path is only reached behind another proxy.
export function clientIp(request: FastifyRequest, trustProxy: boolean): string {
  const peer = normalise(request.ip);
  if (!trustProxy || !isLocalPeer(peer)) return peer;
  const cf = parse(header(request, 'cf-connecting-ip'));
  if (cf) return cf;
  const forwarded = parse(header(request, 'x-forwarded-for')?.split(',', 1)[0]);
  return forwarded ?? peer;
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

function isLocalPeer(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  // Loopback, unique local (fc00::/7), link-local (fe80::/10).
  return ip === '::1' || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);
}
