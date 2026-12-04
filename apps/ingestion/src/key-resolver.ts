import type { PrismaClient, ApiKeyType } from '@moooni/database';
import { sha256Hex } from '@moooni/shared';

export interface ResolvedKey {
  id: string;
  type: ApiKeyType;
  organizationId: string;
  projectId: string;
  applicationId: string | null;
  projectApplicationIds: ReadonlySet<string>;
  /** Internal-traffic exclusion rules (IP / CIDR) per application. */
  excludedIps: ReadonlyMap<string, readonly string[]>;
  allowedOrigins: string[];
  rateLimitPerSec: number;
  expiresAt: number | null;
  /** Organization limits (ADR 0026); cached with the key, so changes apply within the key cache TTL. */
  monthlyEventQuota: number | null;
  suspended: boolean;
}

const INGEST_TYPES: ReadonlySet<ApiKeyType> = new Set(['BROWSER_INGEST', 'SERVER_INGEST', 'AGENT']);

/**
 * Resolves ingestion tokens to credentials with a bounded TTL cache (positive and negative),
 * so the hot path does not hit PostgreSQL per request. Revocation takes effect within the TTL.
 */
export class KeyResolver {
  readonly #prisma: PrismaClient;
  readonly #ttlMs: number;
  readonly #cache = new Map<string, { key: ResolvedKey | null; until: number }>();
  readonly #lastUsedWrite = new Map<string, number>();
  readonly #maxEntries = 20_000;

  constructor(prisma: PrismaClient, ttlMs: number) {
    this.#prisma = prisma;
    this.#ttlMs = ttlMs;
  }

  async resolve(token: string): Promise<ResolvedKey | null> {
    if (token.length < 16 || token.length > 128) return null;
    const hash = sha256Hex(token);
    const now = Date.now();
    const hit = this.#cache.get(hash);
    let key: ResolvedKey | null;
    if (hit && hit.until > now) key = hit.key;
    else {
      key = await this.#load(hash);
      if (this.#cache.size >= this.#maxEntries) this.#cache.delete(this.#cache.keys().next().value!);
      // Negative results cached briefly to blunt brute-force/DoS without delaying key creation much.
      this.#cache.set(hash, { key, until: now + (key ? this.#ttlMs : Math.min(this.#ttlMs, 5000)) });
    }
    if (!key || (key.expiresAt !== null && key.expiresAt <= now)) return null;
    this.#touch(key.id, now);
    return key;
  }

  invalidateAll(): void {
    this.#cache.clear();
  }

  async #load(secretHash: string): Promise<ResolvedKey | null> {
    const k = await this.#prisma.apiKey.findUnique({
      where: { secretHash },
      select: {
        id: true,
        type: true,
        organizationId: true,
        projectId: true,
        applicationId: true,
        allowedOrigins: true,
        rateLimitPerSec: true,
        expiresAt: true,
        revokedAt: true,
        project: { select: { applications: { select: { id: true, excludedIps: true } } } },
        organization: { select: { monthlyEventQuota: true, suspendedAt: true } },
      },
    });
    if (!k || k.revokedAt || !INGEST_TYPES.has(k.type) || !k.projectId) return null;
    return {
      id: k.id,
      type: k.type,
      organizationId: k.organizationId,
      projectId: k.projectId,
      applicationId: k.applicationId,
      projectApplicationIds: new Set(k.project?.applications.map((a) => a.id) ?? []),
      excludedIps: new Map((k.project?.applications ?? []).filter((a) => a.excludedIps.length).map((a) => [a.id, a.excludedIps])),
      allowedOrigins: k.allowedOrigins,
      rateLimitPerSec: k.rateLimitPerSec,
      expiresAt: k.expiresAt ? k.expiresAt.getTime() : null,
      monthlyEventQuota: k.organization.monthlyEventQuota === null ? null : Number(k.organization.monthlyEventQuota),
      suspended: k.organization.suspendedAt !== null,
    };
  }

  /** Throttled last-used timestamp (at most once per minute per key, fire-and-forget). */
  #touch(id: string, now: number): void {
    if ((this.#lastUsedWrite.get(id) ?? 0) > now - 60_000) return;
    this.#lastUsedWrite.set(id, now);
    if (this.#lastUsedWrite.size > this.#maxEntries) this.#lastUsedWrite.clear();
    void this.#prisma.apiKey.update({ where: { id }, data: { lastUsedAt: new Date(now) } }).catch(() => {});
  }
}
