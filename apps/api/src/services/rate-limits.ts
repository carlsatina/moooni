import { AppError, sha256Hex } from '@moooni/shared';
import type { RateLimiter } from '@moooni/queue';
import type { FastifyRequest } from 'fastify';

/**
 * API rate limits (ADR 0040). They share the ingestion limiter: buckets in Redis when the queue runs on Redis (one
 * budget across API replicas), process-local otherwise. Subjects are hashed so addresses and e-mail addresses never
 * appear in Redis key names. Each returns 0 when allowed, else the seconds to wait.
 */
export function limit(rl: RateLimiter, name: string, perMinute: number, burst = perMinute) {
  return (subject: string): Promise<number> => rl.take(`api:${name}:${sha256Hex(subject)}`, 1, perMinute / 60, burst);
}

/**
 * Per-caller limit for routes that make the server do outbound work (test a monitor, test a channel). Keyed by user
 * or API key, falling back to the client address. Throws RATE_LIMITED when over.
 */
export function perCallerLimit(rl: RateLimiter, name: string, perMinute: number, burst = perMinute) {
  const take = limit(rl, name, perMinute, burst);
  return async (req: FastifyRequest): Promise<void> => {
    const p = req.principal;
    const id = p?.kind === 'user' ? `u:${p.userId}` : p?.kind === 'apiKey' ? `k:${p.apiKeyId}` : `ip:${req.ip}`;
    const wait = await take(id);
    if (wait) throw new AppError('RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: wait });
  };
}

/** Per-client-address limit for public routes. Resolves true when the request is over the limit. */
export function perAddressLimit(rl: RateLimiter, name: string, perMinute: number, burst = perMinute) {
  const take = limit(rl, name, perMinute, burst);
  return async (req: FastifyRequest): Promise<boolean> => (await take(req.ip)) > 0;
}
