import type { NormalizedEvent, TransactionData } from '@moooni/telemetry-schema';
import type { TraceStore } from '@moooni/telemetry-storage';

/**
 * Stores TRANSACTION events: names are folded to '<other>' once a project has `maxNames` distinct names (cardinality
 * cap, ADR 0016). Known names are cached per project for a few minutes so most batches need no lookup.
 */
export class TraceProcessor {
  readonly #store: TraceStore;
  readonly #maxNames: number;
  readonly #known = new Map<string, { names: Map<string, string>; at: number }>();
  constructor(store: TraceStore, maxNames: number) {
    this.#store = store;
    this.#maxNames = maxNames;
  }

  async process(events: NormalizedEvent[]): Promise<number> {
    const byProject = new Map<string, NormalizedEvent[]>();
    for (const e of events) {
      let l = byProject.get(e.projectId);
      if (!l) byProject.set(e.projectId, (l = []));
      l.push(e);
    }
    const out: NormalizedEvent[] = [];
    const now = Date.now();
    for (const [projectId, list] of byProject) {
      let cache = this.#known.get(projectId);
      if (!cache || now - cache.at > 5 * 60_000) this.#known.set(projectId, (cache = { names: new Map(), at: now }));
      const missing = [...new Set(list.map((e) => (e.data as unknown as TransactionData).name))].filter((n) => !cache!.names.has(n));
      if (missing.length) {
        const resolved = await this.#store.resolveNames({ organizationId: list[0]!.organizationId, projectId }, missing, this.#maxNames);
        for (const [k, v] of resolved) cache.names.set(k, v);
      }
      for (const e of list) {
        const d = e.data as unknown as TransactionData;
        const name = cache.names.get(d.name) ?? d.name;
        out.push(name === d.name ? e : { ...e, data: { ...e.data, name } });
      }
    }
    return this.#store.insert(out);
  }
}
