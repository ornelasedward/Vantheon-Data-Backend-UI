import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { clientIp } from './client-ip';

const req = (ip: string, headers: Record<string, string> = {}) => ({ ip, headers }) as unknown as FastifyRequest;
// Every forwarding header a client could send itself.
const spoofed = { 'cf-connecting-ip': '6.6.6.6', 'x-real-ip': '7.7.7.7', 'x-forwarded-for': '8.8.8.8' };

describe('clientIp', () => {
  describe('TRUST_PROXY=off', () => {
    it('ignores every forwarding header: the socket address', () => {
      expect(clientIp(req('203.0.113.1', spoofed), 'off')).toBe('203.0.113.1');
      expect(clientIp(req('127.0.0.1', spoofed), 'off')).toBe('127.0.0.1');
    });
  });

  describe('TRUST_PROXY=cloudflare', () => {
    it('keys on CF-Connecting-IP', () => {
      expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '5.5.5.5' }), 'cloudflare')).toBe('5.5.5.5');
    });
    it('ignores a spoofed X-Real-IP and X-Forwarded-For', () => {
      expect(clientIp(req('127.0.0.1', { ...spoofed, 'cf-connecting-ip': '5.5.5.5' }), 'cloudflare')).toBe('5.5.5.5');
      expect(clientIp(req('127.0.0.1', { 'x-real-ip': '7.7.7.7', 'x-forwarded-for': '8.8.8.8' }), 'cloudflare')).toBe('127.0.0.1');
    });
    it('falls back to the socket address when CF-Connecting-IP is missing or not an IP', () => {
      expect(clientIp(req('127.0.0.1'), 'cloudflare')).toBe('127.0.0.1');
      expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': 'not-an-ip' }), 'cloudflare')).toBe('127.0.0.1');
    });
  });

  describe('TRUST_PROXY=nginx', () => {
    it('keys on X-Real-IP', () => {
      expect(clientIp(req('172.18.0.2', { 'x-real-ip': '5.5.5.5', 'x-forwarded-for': '8.8.8.8, 9.9.9.9' }), 'nginx')).toBe('5.5.5.5');
    });
    it('without X-Real-IP uses the LAST X-Forwarded-For entry (the hop nginx appended)', () => {
      expect(clientIp(req('172.18.0.2', { 'x-forwarded-for': '3.3.3.3, 5.5.5.5' }), 'nginx')).toBe('5.5.5.5');
      expect(clientIp(req('172.18.0.2', { 'x-forwarded-for': '5.5.5.5' }), 'nginx')).toBe('5.5.5.5');
    });
    it('a client cannot get a fresh bucket by changing the first X-Forwarded-For entry', () => {
      const keys = ['1.1.1.1', '2.2.2.2', 'junk'].map((first) =>
        clientIp(req('172.18.0.2', { 'x-forwarded-for': `${first}, 5.5.5.5` }), 'nginx'),
      );
      expect(keys).toEqual(['5.5.5.5', '5.5.5.5', '5.5.5.5']);
    });
    it('ignores a spoofed CF-Connecting-IP', () => {
      expect(clientIp(req('172.18.0.2', { 'cf-connecting-ip': '6.6.6.6', 'x-real-ip': '5.5.5.5' }), 'nginx')).toBe('5.5.5.5');
      expect(clientIp(req('172.18.0.2', { 'cf-connecting-ip': '6.6.6.6' }), 'nginx')).toBe('172.18.0.2');
    });
    it('a header that is not an IP falls through; a bad last entry is never replaced by an earlier one', () => {
      expect(clientIp(req('172.18.0.2', { 'x-real-ip': 'garbage', 'x-forwarded-for': '5.5.5.5' }), 'nginx')).toBe('5.5.5.5');
      expect(clientIp(req('172.18.0.2', { 'x-forwarded-for': '3.3.3.3, garbage' }), 'nginx')).toBe('172.18.0.2');
    });
  });

  it('normalises IPv4-mapped IPv6 in the peer and in headers', () => {
    expect(clientIp(req('::ffff:9.9.9.9'), 'off')).toBe('9.9.9.9');
    expect(clientIp(req('::ffff:127.0.0.1', { 'cf-connecting-ip': '::ffff:5.5.5.5' }), 'cloudflare')).toBe('5.5.5.5');
    expect(clientIp(req('::ffff:172.18.0.2', { 'x-real-ip': '::ffff:5.5.5.5' }), 'nginx')).toBe('5.5.5.5');
  });
});
