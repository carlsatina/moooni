import type { Logger } from '@moooni/shared';
import type { ErrorData, NormalizedEvent } from '@moooni/telemetry-schema';
import type { GroupedErrorEvent, IssueStore } from '@moooni/telemetry-storage';
import { groupError } from './fingerprint.ts';

/** Rewrites minified frames to original sources when source maps are available (Phase 3, source maps). */
export interface Symbolicator {
  symbolicate(event: NormalizedEvent, data: ErrorData): Promise<ErrorData>;
}

export const noSymbolication: Symbolicator = { symbolicate: async (_e, d) => d };

/** ERROR events: symbolicate → group into issues → store occurrences, counters and regressions. */
export class ErrorProcessor {
  readonly #issues: IssueStore;
  readonly #symbolicator: Symbolicator;
  readonly #logger: Logger;
  constructor(issues: IssueStore, logger: Logger, symbolicator: Symbolicator = noSymbolication) {
    this.#issues = issues;
    this.#logger = logger;
    this.#symbolicator = symbolicator;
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
    return this.#issues.record(grouped);
  }
}
