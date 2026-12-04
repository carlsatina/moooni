import { AppError, TokenBuckets } from '@moooni/shared';
import type { FastifyRequest } from 'fastify';

/**
 * Per-caller limit for routes that make the server do outbound work (test a monitor, test a channel). Keyed by user
 * or API key, falling back to the client address. In-process: with several API replicas each enforces it alone.
 */
export function perCallerLimit(perMinute: number, burst = perMinute) {
  const buckets = new TokenBuckets(20_000);
  return (req: FastifyRequest): void => {
    const p = req.principal;
    const id = p?.kind === 'user' ? `u:${p.userId}` : p?.kind === 'apiKey' ? `k:${p.apiKeyId}` : `ip:${req.ip}`;
    const wait = buckets.take(id, 1, perMinute / 60, burst);
    if (wait) throw new AppError('RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: wait });
  };
}

/** Per-client-address limit for public routes. Returns true when the request is over the limit. */
export function perAddressLimit(perMinute: number, burst = perMinute) {
  const buckets = new TokenBuckets(50_000);
  return (req: FastifyRequest): boolean => buckets.take(req.ip, 1, perMinute / 60, burst) > 0;
}
