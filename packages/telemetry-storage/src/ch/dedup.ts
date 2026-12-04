import { createHash } from 'node:crypto';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import { type ClickHouseClient, Params, rows } from './client.ts';

/**
 * The events of a batch not yet stored in `table` (ADR 0019 idempotency): duplicates inside the batch are dropped and
 * one lookup — bloom-filter index on event_id, bounded by the batch's organizations, projects and time range — finds
 * those already written by an earlier attempt.
 */
export async function freshEvents(ch: ClickHouseClient, table: string, events: NormalizedEvent[]): Promise<NormalizedEvent[]> {
  const unique = new Map<string, NormalizedEvent>();
  for (const e of events) if (!unique.has(`${e.projectId}/${e.eventId}`)) unique.set(`${e.projectId}/${e.eventId}`, e);
  const fresh = [...unique.values()];
  if (fresh.length === 0) return fresh;
  let lo = Infinity;
  let hi = -Infinity;
  for (const e of fresh) {
    lo = Math.min(lo, e.ts);
    hi = Math.max(hi, e.ts);
  }
  const p = new Params();
  const existing = await rows<{ p: string; e: string }>(
    ch,
    `SELECT toString(project_id) p, toString(event_id) e FROM ${table}
     WHERE organization_id IN ${p.add([...new Set(fresh.map((e) => e.organizationId))], 'Array(UUID)')}
       AND project_id IN ${p.add([...new Set(fresh.map((e) => e.projectId))], 'Array(UUID)')}
       AND ts >= ${p.time(lo)} AND ts <= ${p.time(hi)}
       AND event_id IN ${p.add(fresh.map((e) => e.eventId), 'Array(UUID)')}`,
    p,
  );
  if (!existing.length) return fresh;
  const seen = new Set(existing.map((r) => `${r.p}/${r.e}`));
  return fresh.filter((e) => !seen.has(`${e.projectId}/${e.eventId}`));
}

/** insert_deduplication_token for a batch: a retried identical block is dropped by ClickHouse itself. */
export function dedupToken(events: NormalizedEvent[]): string {
  return createHash('sha256').update(events.map((e) => `${e.projectId}/${e.eventId}`).sort().join(',')).digest('hex');
}
