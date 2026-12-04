import { createClient, type ClickHouseClient } from '@clickhouse/client';

export type { ClickHouseClient };

/**
 * ClickHouse HTTP client (ADR 0019). The URL carries credentials and database: http://user:pass@host:8123/moooni.
 * Timestamps are always passed as epoch milliseconds and read back with toUnixTimestamp64Milli, so no value depends
 * on server or session time zones.
 */
export function createClickHouse(url: string): ClickHouseClient {
  return createClient({
    url,
    request_timeout: 60_000,
    max_open_connections: 20,
    compression: { request: true, response: true },
    clickhouse_settings: {
      date_time_input_format: 'best_effort',
      output_format_json_quote_64bit_integers: 0,
      // Inserts return once the data is written to a part (no async insert buffering, so an ack means stored). Async
      // inserts were measured and rejected (ADR 0022): each batch's deduplication token gets its own buffer, so nothing
      // is combined and every insert waits for its own flush. Workers batch instead (WORKER_LINGER_MS).
      async_insert: 0,
    },
  });
}

/** Named query parameters with typed placeholders: `p.add(v, 'UUID')` → `{p3:UUID}`. */
export class Params {
  readonly values: Record<string, unknown> = {};
  #n = 0;
  add(v: unknown, type: string): string {
    const k = `p${++this.#n}`;
    this.values[k] = v;
    return `{${k}:${type}}`;
  }
  /** Epoch-millisecond timestamp parameter as DateTime64(3, 'UTC'). */
  time(d: Date | number): string {
    return `fromUnixTimestamp64Milli(${this.add(typeof d === 'number' ? d : d.getTime(), 'Int64')}, 'UTC')`;
  }
}

export async function rows<T = Record<string, unknown>>(ch: ClickHouseClient, query: string, params: Params | Record<string, unknown> = {}): Promise<T[]> {
  const rs = await ch.query({ query, format: 'JSONEachRow', query_params: params instanceof Params ? params.values : params });
  return rs.json<T>();
}

/** Formats epoch ms as an ISO-8601 string accepted by best_effort DateTime64 parsing. */
export const chTime = (ms: number): string => new Date(ms).toISOString();
export const iso = (ms: number | string): string => new Date(Number(ms)).toISOString();
/** ClickHouse stores absent strings as '' (non-nullable columns); the API returns null for them. */
export const nz = (s: unknown): string | null => (s === '' || s === null || s === undefined ? null : String(s));
