import { Writable } from 'node:stream';
import type { NodeClient } from '../client.ts';
import type { Severity } from '../types.ts';

const LEVELS: [number, Severity][] = [[60, 'FATAL'], [50, 'ERROR'], [40, 'WARN'], [30, 'INFO'], [20, 'DEBUG'], [0, 'TRACE']];
const RESERVED = new Set(['level', 'time', 'msg', 'pid', 'hostname', 'v', 'name', 'err']);

/**
 * A pino destination stream that forwards log lines to Moooni:
 *   pino({}, pino.multistream([{ stream: process.stdout }, { stream: Monitor.pinoStream() }]))
 * `err` objects become attributes; request/trace ids come from the active request context.
 */
export function pinoStream(get: () => NodeClient | null): Writable {
  return new Writable({
    write(chunk: Buffer, _enc, cb) {
      try {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          const o = JSON.parse(line) as Record<string, unknown>;
          const level = typeof o.level === 'number' ? o.level : 30;
          const sev = LEVELS.find(([n]) => level >= n)![1];
          const attrs: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(o)) if (!RESERVED.has(k)) attrs[k] = v;
          const err = o.err as { type?: string; message?: string; stack?: string } | undefined;
          if (err) {
            attrs['error.type'] = err.type;
            attrs['error.message'] = err.message;
            attrs['error.stack'] = err.stack?.slice(0, 2000);
          }
          get()?.log(sev, String(o.msg ?? err?.message ?? ''), attrs, typeof o.name === 'string' ? o.name : undefined);
        }
      } catch {
        /* a malformed line must never break logging */
      }
      cb();
    },
  });
}
