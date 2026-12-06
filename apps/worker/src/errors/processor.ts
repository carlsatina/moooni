import { findOwner, ownerSubject, type Logger, type OwnerRule } from '@moooni/shared';
import type { ErrorData, NormalizedEvent } from '@moooni/telemetry-schema';
import type { GroupedErrorEvent, IssueStore } from '@moooni/telemetry-storage';
import { groupError } from './fingerprint.ts';

/** Rewrites minified frames to original sources when source maps are available (Phase 3, source maps). */
export interface Symbolicator {
  symbolicate(event: NormalizedEvent, data: ErrorData): Promise<ErrorData>;
}

export const noSymbolication: Symbolicator = { symbolicate: async (_e, d) => d };

/** A project's ownership rules in order, limited to assignees who are still members (ADR 0044). */
export type OwnerLookup = (projectId: string) => Promise<OwnerRule[]>;

interface OwnerRuleRows {
  issueOwnerRule: {
    findMany(args: {
      where: { projectId: string };
      orderBy: { position: 'asc' };
      select: { matchOn: true; pattern: true; assigneeId: true; project: { select: { organizationId: true } }; assignee: { select: { memberships: { select: { organizationId: true } } } } };
    }): Promise<{ matchOn: string; pattern: string; assigneeId: string; project: { organizationId: string }; assignee: { memberships: { organizationId: string }[] } }[]>;
  };
}

/** Ownership rules from the database, cached per project for `ttlMs` (rule changes apply within that time). */
export function prismaOwnerLookup(prisma: OwnerRuleRows, ttlMs = 30_000): OwnerLookup {
  const cache = new Map<string, { at: number; rules: Promise<OwnerRule[]> }>();
  return (projectId) => {
    const hit = cache.get(projectId);
    if (hit && Date.now() - hit.at < ttlMs) return hit.rules;
    const rules = prisma.issueOwnerRule
      .findMany({
        where: { projectId },
        orderBy: { position: 'asc' },
        select: { matchOn: true, pattern: true, assigneeId: true, project: { select: { organizationId: true } }, assignee: { select: { memberships: { select: { organizationId: true } } } } },
      })
      .then((rows) =>
        rows
          .filter((r) => r.assignee.memberships.some((m) => m.organizationId === r.project.organizationId))
          .map((r) => ({ matchOn: r.matchOn as OwnerRule['matchOn'], pattern: r.pattern, assigneeId: r.assigneeId })),
      );
    rules.catch(() => cache.delete(projectId));
    cache.set(projectId, { at: Date.now(), rules });
    return rules;
  };
}

/** ERROR events: symbolicate → group into issues → store occurrences, counters and regressions. */
export class ErrorProcessor {
  readonly #issues: IssueStore;
  readonly #symbolicator: Symbolicator;
  readonly #logger: Logger;
  readonly #owners: OwnerLookup | undefined;
  constructor(issues: IssueStore, logger: Logger, symbolicator: Symbolicator = noSymbolication, owners?: OwnerLookup) {
    this.#issues = issues;
    this.#logger = logger;
    this.#symbolicator = symbolicator;
    this.#owners = owners;
  }

  async process(events: NormalizedEvent[]) {
    const grouped: GroupedErrorEvent[] = [];
    for (const event of events) {
      let data = event.data as unknown as ErrorData;
      try {
        data = await this.#symbolicator.symbolicate(event, data);
      } catch (err) {
        // A broken source map must never lose the error itself.
        this.#logger.warn({ err, eventId: event.eventId }, 'symbolication failed; storing minified frames');
      }
      const g = groupError(data);
      const primary = data.exceptions[0]!;
      grouped.push({
        event: { ...event, data: data as unknown as Record<string, unknown> },
        fingerprint: g.fingerprint,
        title: g.title,
        culprit: g.culprit,
        exceptionType: primary.type,
        level: data.level ?? (event.severity !== null && event.severity >= 6 ? 'fatal' : 'error'),
        grouping: g.strategy,
        userId: data.user_id ?? null,
      });
    }
    const result = await this.#issues.record(grouped);
    if (this.#owners && result.newIssues.length) await this.#assign(grouped, result);
    return result;
  }

  /** New issues get the assignee of the first matching ownership rule. Never fails the batch (already stored). */
  async #assign(grouped: GroupedErrorEvent[], result: { newIssues: string[]; issueIds: Map<string, string> }) {
    const pending = new Set(result.newIssues);
    for (const g of grouped) {
      const id = result.issueIds.get(`${g.event.projectId}|${g.fingerprint}`);
      if (!id || !pending.has(id)) continue;
      pending.delete(id);
      try {
        const rules = await this.#owners!(g.event.projectId);
        if (!rules.length) continue;
        const owner = findOwner(rules, ownerSubject(g.event.data as ErrorData, g.event.service));
        if (!owner) continue;
        await this.#issues.update({ organizationId: g.event.organizationId, projectId: g.event.projectId }, id, null, {
          assigneeId: owner.assigneeId,
          reason: `Ownership rule: ${owner.matchOn} ${owner.pattern}`,
        });
      } catch (err) {
        this.#logger.warn({ err, issueId: id }, 'ownership rule assignment failed');
      }
    }
  }
}
