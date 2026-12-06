import { HttpException } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { Request } from 'express';

export class KhutbahHttpError extends HttpException {
  constructor(readonly code: string, status: number, readonly retryAfter?: number) {
    super(code, status);
  }
}

export function sessionHash(request: Request): Buffer {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
  if (!token) throw new KhutbahHttpError('session_not_found', 404);
  return createHash('sha256').update(token).digest();
}

export function ownsSession(stored: Buffer, presented: Buffer): boolean {
  return stored.length === presented.length && timingSafeEqual(stored, presented);
}

export function clientIp(request: Request): string {
  const value = process.env.VERCEL === '1'
    ? request.headers['x-vercel-forwarded-for']
    : request.socket.remoteAddress;
  if (typeof value !== 'string' || !isIP(value.trim())) throw new KhutbahHttpError('network_identity_unavailable', 503);
  return value.trim();
}

function ipv6Groups(address: string) {
  const [left, right] = address.split('::');
  const before = left ? left.split(':') : [];
  const after = right ? right.split(':') : [];
  return right === undefined ? before : [...before, ...Array(8 - before.length - after.length).fill('0'), ...after];
}

export function canonicalIp(ip: string): string {
  const address = ip.toLowerCase().split('%', 1)[0];
  if (isIP(address) !== 6) return address;
  const normalized = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const groups = ipv6Groups(normalized);
  if (!groups.slice(0, 5).every(group => parseInt(group, 16) === 0) || groups[5] !== 'ffff') return normalized;
  const high = parseInt(groups[6], 16);
  const low = parseInt(groups[7], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function ipQuotaKey(ip: string, secret: string): string {
  const address = canonicalIp(ip);
  const network = isIP(address) === 6 ? ipv6Groups(address).slice(0, 4).join(':') + '::/64' : address;
  return createHmac('sha256', secret).update(network).digest('hex');
}

export function refQuotaKey(token: string, secret: string): string {
  return 'ref:' + createHmac('sha256', secret).update(token).digest('hex');
}
