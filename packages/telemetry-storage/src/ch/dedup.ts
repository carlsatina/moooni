import { createHash } from 'node:crypto';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import { type ClickHouseClient, Params } from './client.ts';

/**
 * The events of a batch not yet stored in `table` (ADR 0019 idempotency): duplicates inside the batch are dropped and
 * one lookup — bloom-filter index on event_id, bounded by the batch's organizations, projects and time range — finds
 * those already written by an earlier attempt.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function freshEvents(ch: ClickHouseClient, table: string, events: NormalizedEvent[]): Promise<NormalizedEvent[]> {
  const unique = new Map<string, NormalizedEvent>();
  for (const e of events) if (!unique.has(`${e.projectId}/${e.eventId}`)) unique.set(`${e.projectId}/${e.eventId}`, e);
  const fresh = [...unique.values()];
  if (fresh.length === 0) return fresh;
  // One lookup per batch (concurrent lookups contend with inserts for the table's parts lock). The ids go into the
  // query body as validated UUID literals: as a query parameter they travel in the URL/form, which ClickHouse caps
  // (~128 KB, i.e. ~3 000 ids).
  const ids = fresh.map((e) => e.eventId.toLowerCase());
  const bad = ids.find((id) => !UUID.test(id));
  if (bad !== undefined) throw new Error(`invalid event id: ${bad.slice(0, 64)}`);
  let lo = Infinity;
  let hi = -Infinity;
  for (const e of fresh) {
    lo = Math.min(lo, e.ts);
    hi = Math.max(hi, e.ts);
  }
  const p = new Params();
  const rs = await ch.query({
    query: `SELECT toString(project_id) p, toString(event_id) e FROM ${table}
     WHERE organization_id IN ${p.add([...new Set(fresh.map((e) => e.organizationId))], 'Array(UUID)')}
       AND project_id IN ${p.add([...new Set(fresh.map((e) => e.projectId))], 'Array(UUID)')}
       AND ts >= ${p.time(lo)} AND ts <= ${p.time(hi)}
       AND event_id IN (${ids.map((id) => `'${id}'`).join(',')})`,
    format: 'JSONEachRow',
    query_params: p.values,
    // The id list makes the text large: keep system.query_log from storing it in full for every write.
    clickhouse_settings: { max_query_size: String(64 * 1024 + ids.length * 48), log_queries_cut_to_length: '512' },
  });
  const existing = await rs.json<{ p: string; e: string }>();
  if (!existing.length) return fresh;
  const seen = new Set(existing.map((r) => `${r.p}/${r.e}`));
  return fresh.filter((e) => !seen.has(`${e.projectId}/${e.eventId}`));
}

/** insert_deduplication_token for a batch: a retried identical block is dropped by ClickHouse itself. */
export function dedupToken(events: NormalizedEvent[]): string {
  return createHash('sha256').update(events.map((e) => `${e.projectId}/${e.eventId}`).sort().join(',')).digest('hex');
}
