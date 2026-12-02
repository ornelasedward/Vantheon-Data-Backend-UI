import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { clientIp } from './client-ip';

const req = (ip: string, headers: Record<string, string> = {}) => ({ ip, headers }) as unknown as FastifyRequest;

describe('clientIp', () => {
  it('TRUST_PROXY on + CF-Connecting-IP from a local proxy is that IP', () => {
    expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '5.5.5.5', 'x-forwarded-for': '3.3.3.3' }), true)).toBe('5.5.5.5');
  });
  it('TRUST_PROXY on + no CF-Connecting-IP uses the first X-Forwarded-For entry', () => {
    expect(clientIp(req('172.18.0.2', { 'x-forwarded-for': '3.3.3.3, 10.0.0.1' }), true)).toBe('3.3.3.3');
  });
  it('TRUST_PROXY on + no headers is request.ip', () => {
    expect(clientIp(req('127.0.0.1'), true)).toBe('127.0.0.1');
  });
  it('TRUST_PROXY off ignores both headers', () => {
    expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '5.5.5.5', 'x-forwarded-for': '3.3.3.3' }), false)).toBe('127.0.0.1');
  });
  it('TRUST_PROXY on + a garbage header falls through to the next source', () => {
    expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': '3.3.3.3' }), true)).toBe('3.3.3.3');
    expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '', 'x-forwarded-for': 'garbage, 4.4.4.4' }), true)).toBe('127.0.0.1');
  });
  it('TRUST_PROXY on + a public peer ignores the headers', () => {
    expect(clientIp(req('8.8.8.8', { 'cf-connecting-ip': '5.5.5.5', 'x-forwarded-for': '3.3.3.3' }), true)).toBe('8.8.8.8');
  });
  it('normalises IPv4-mapped IPv6 in the peer and in headers', () => {
    expect(clientIp(req('::ffff:9.9.9.9'), false)).toBe('9.9.9.9');
    expect(clientIp(req('::ffff:127.0.0.1', { 'cf-connecting-ip': '::ffff:5.5.5.5' }), true)).toBe('5.5.5.5');
  });
});
