import { AnyMap, originalPositionFor, sourceContentFor, type TraceMap } from '@jridgewell/trace-mapping';
import type { ErrorData, NormalizedEvent, StackFrame } from '@moooni/telemetry-schema';
import type { ArtifactStore } from '@moooni/telemetry-storage';
import type { Symbolicator } from './processor.ts';

export interface SourceMapRef {
  name: string;
  storageKey: string;
}

/** Finds uploaded source maps for (project, release) by artifact name. */
export type SourceMapLookup = (projectId: string, release: string, names: string[]) => Promise<SourceMapRef[]>;

/**
 * Names an uploaded map may have been registered under for a frame URL:
 * the exact URL (without query/fragment) and `~/path` (any host).
 */
export function artifactNames(filename: string): string[] {
  const clean = filename.split(/[?#]/)[0]!;
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]+(\/.*)$/i.exec(clean);
  if (m) return [clean, `~${m[1]}`];
  if (clean.startsWith('/')) return [`~${clean}`];
  return [clean];
}

/** webpack:///./src/a.ts, webpack://app/src/a.ts, ../../src/a.ts → src/a.ts */
export function cleanSource(source: string): string {
  let s = source.replace(/^webpack(-internal)?:\/\/[^/]*\//, '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, '');
  s = s.replace(/^(\.\.?\/)+/, '').replace(/^\/+/, '');
  const nm = s.lastIndexOf('node_modules/');
  return nm >= 0 ? s.slice(nm) : s;
}

/** `k`, `Object.k`, `t.e` — names a minifier produced. */
export const looksMinified = (fn: string) => (fn.split('.').pop() ?? '').replace(/^[<[]|[>\]]$/g, '').length <= 2;

const CONTEXT = 3;
const LINE_MAX = 1024;
const line = (l: string | undefined) => (l ?? '').slice(0, LINE_MAX);

interface Cached {
  map: TraceMap | null;
  lines: Map<string, string[] | null>;
}

/**
 * Rewrites minified browser frames to their original source positions using uploaded source maps.
 * Runs before grouping, so issues are keyed on original files/functions. Never fetches maps from the network.
 */
export class SourceMapSymbolicator implements Symbolicator {
  readonly #lookup: SourceMapLookup;
  readonly #store: ArtifactStore;
  readonly #maxMaps: number;
  readonly #refTtlMs: number;
  /** storageKey → parsed map (LRU by insertion order). */
  readonly #maps = new Map<string, Cached>();
  /** project|release|name → ref (or null), so events without maps don't hit the database every time. */
  readonly #refs = new Map<string, { ref: SourceMapRef | null; at: number }>();

  constructor(lookup: SourceMapLookup, store: ArtifactStore, opts: { maxMaps?: number; refTtlMs?: number } = {}) {
    this.#lookup = lookup;
    this.#store = store;
    this.#maxMaps = opts.maxMaps ?? 20;
    this.#refTtlMs = opts.refTtlMs ?? 60_000;
  }

  async symbolicate(event: NormalizedEvent, data: ErrorData): Promise<ErrorData> {
    if (!event.release) return data;
    const files = new Set<string>();
    for (const ex of data.exceptions)
      for (const f of ex.stacktrace?.frames ?? []) if (f.filename && f.lineno && f.colno !== undefined) files.add(f.filename);
    if (files.size === 0) return data;

    const refs = await this.#resolveRefs(event.projectId, event.release, [...files]);
    if (refs.size === 0) return data;

    const exceptions = [];
    for (const ex of data.exceptions) {
      const frames = ex.stacktrace?.frames;
      if (!frames?.length) {
        exceptions.push(ex);
        continue;
      }
      const mapped = await Promise.all(frames.map(async (f) => this.#mapFrame(f, f.filename ? refs.get(f.filename) : undefined)));
      // A frame's own position points at the call it makes, whose original name is the *callee's* name:
      // name each frame after the call-site token of its caller (frames are oldest call first).
      const out: StackFrame[] = mapped.map((m, i) => {
        if (!m) return frames[i]!;
        const callerName = i > 0 ? mapped[i - 1]?.callSiteName : undefined;
        const { callSiteName: _c, frame } = m;
        if (callerName) return { ...frame, function: callerName };
        // No mapped caller (outermost frame): a minified name like `Object.k` changes every build — drop it.
        const { function: fn, ...rest } = frame;
        return fn && !looksMinified(fn) ? frame : rest;
      });
      exceptions.push({ ...ex, stacktrace: { frames: out } });
    }
    return { ...data, exceptions };
  }

  async #resolveRefs(projectId: string, release: string, files: string[]): Promise<Map<string, SourceMapRef>> {
    const now = Date.now();
    const byFile = new Map<string, SourceMapRef>();
    const missing = new Set<string>();
    const candidates = new Map(files.map((f) => [f, artifactNames(f)]));
    for (const names of candidates.values())
      for (const n of names) {
        const c = this.#refs.get(`${projectId}|${release}|${n}`);
        if (!c || now - c.at > this.#refTtlMs) missing.add(n);
      }
    if (missing.size) {
      const found = await this.#lookup(projectId, release, [...missing]);
      const byName = new Map(found.map((r) => [r.name, r]));
      if (this.#refs.size > 10_000) this.#refs.clear();
      for (const n of missing) this.#refs.set(`${projectId}|${release}|${n}`, { ref: byName.get(n) ?? null, at: now });
    }
    for (const [file, names] of candidates)
      for (const n of names) {
        const ref = this.#refs.get(`${projectId}|${release}|${n}`)?.ref;
        if (ref) {
          byFile.set(file, ref);
          break;
        }
      }
    return byFile;
  }

  async #load(ref: SourceMapRef): Promise<Cached> {
    const hit = this.#maps.get(ref.storageKey);
    if (hit) {
      this.#maps.delete(ref.storageKey);
      this.#maps.set(ref.storageKey, hit);
      return hit;
    }
    const buf = await this.#store.get(ref.storageKey);
    let map: TraceMap | null = null;
    if (buf) {
      try {
        map = new AnyMap(buf.toString('utf8'));
      } catch {
        map = null; // validated on upload; a corrupt file must not break error storage
      }
    }
    const entry: Cached = { map, lines: new Map() };
    this.#maps.set(ref.storageKey, entry);
    while (this.#maps.size > this.#maxMaps) this.#maps.delete(this.#maps.keys().next().value!);
    return entry;
  }

  async #mapFrame(f: StackFrame, ref: SourceMapRef | undefined): Promise<{ frame: StackFrame; callSiteName?: string } | null> {
    if (!ref || !f.lineno || f.colno === undefined) return null;
    const cached = await this.#load(ref);
    if (!cached.map) return null;
    const pos = originalPositionFor(cached.map, { line: f.lineno, column: Math.max(0, f.colno - 1) });
    if (pos.source === null || pos.line === null) return null;
    const source = cleanSource(pos.source);
    let src = cached.lines.get(pos.source);
    if (src === undefined) {
      const content = sourceContentFor(cached.map, pos.source);
      src = content === null ? null : content.split('\n');
      cached.lines.set(pos.source, src);
    }
    const i = pos.line - 1;
    const frame: StackFrame = {
      filename: source,
      abs_path: f.abs_path ?? f.filename,
      ...(f.function ? { function: f.function } : {}),
      lineno: pos.line,
      colno: (pos.column ?? 0) + 1,
      in_app: f.in_app !== false && !source.startsWith('node_modules/') && !source.includes('/node_modules/'),
      ...(src && src[i] !== undefined
        ? {
            context_line: line(src[i]),
            pre_context: src.slice(Math.max(0, i - CONTEXT), i).map(line),
            post_context: src.slice(i + 1, i + 1 + CONTEXT).map(line),
          }
        : {}),
    };
    return { frame, ...(pos.name ? { callSiteName: pos.name } : {}) };
  }
}

/** Lookup backed by the `source_map_artifacts` table. */
export function prismaSourceMapLookup(prisma: {
  sourceMapArtifact: {
    findMany(args: { where: { projectId: string; release: string; name: { in: string[] } }; select: { name: true; storageKey: true } }): Promise<SourceMapRef[]>;
  };
}): SourceMapLookup {
  return (projectId, release, names) =>
    prisma.sourceMapArtifact.findMany({ where: { projectId, release, name: { in: names } }, select: { name: true, storageKey: true } });
}
