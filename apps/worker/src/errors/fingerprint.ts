import { createHash } from 'node:crypto';
import type { ErrorData, ExceptionData, StackFrame } from '@moooni/telemetry-schema';

/**
 * Issue grouping. Stable across releases and deploys: line/column numbers, build hashes, query strings,
 * hosts and variable parts of messages are ignored. See docs/adr/0010-error-issues.md.
 */
export interface Grouping {
  fingerprint: string;
  title: string;
  culprit: string | null;
  /** Which strategy produced the fingerprint (shown in the UI to explain grouping). */
  strategy: 'custom' | 'stacktrace' | 'message';
}

const MAX_FRAMES = 10;

/** `https://cdn.x.com/assets/app.3f9a1c2b.js?v=1` → `assets/app.js`; `/srv/app/node_modules/x/y.js` → `node_modules/x/y.js` */
export function normalizeFilename(f: string | undefined): string {
  if (!f) return '';
  let s = f.split(/[?#]/)[0]!;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, ''); // scheme + host
  s = s.replace(/^webpack(-internal)?:\/{2,3}(\.\/)?/, '');
  const nm = s.lastIndexOf('node_modules/');
  if (nm >= 0) s = s.slice(nm);
  s = s.replace(/^\/+/, '');
  // build hashes in file names: app.3f9a1c2b.js, chunk-ABCD1234.js, index-BkH2x_9a.js
  s = s.replace(/([.-])[A-Za-z0-9_]{8,}(?=\.(m?js|cjs|ts|tsx|jsx|vue|css)$)/, '');
  // absolute deploy paths that differ per release: keep the last 3 segments outside node_modules
  if (nm < 0) s = s.split('/').slice(-3).join('/');
  return s;
}

export function normalizeFunction(fn: string | undefined): string {
  if (!fn) return '';
  return fn
    .replace(/^async\s+/, '')
    .replace(/^(Object|Module|exports)\./, '')
    .replace(/\s*\[as [^\]]+\]$/, '')
    .replace(/<anonymous>|\?/g, '')
    .trim();
}

/** Replaces the variable parts of a message so "User 42 not found" and "User 7 not found" group together. */
export function normalizeMessage(m: string | undefined): string {
  if (!m) return '';
  return m
    .slice(0, 500)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, '<email>')
    .replace(/\bhttps?:\/\/\S+/g, '<url>')
    .replace(/(["'`]).*?\1/g, '<str>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\d+(\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

function frameKey(f: StackFrame): string {
  const file = f.module || normalizeFilename(f.filename ?? f.abs_path);
  const fn = normalizeFunction(f.function);
  const ctx = f.context_line?.trim().slice(0, 200) ?? '';
  return `${file}|${fn}|${ctx}`;
}

function groupingFrames(e: ExceptionData): StackFrame[] {
  const frames = e.stacktrace?.frames ?? [];
  const inApp = frames.filter((f) => f.in_app === true);
  const chosen = inApp.length ? inApp : frames;
  // Frames without a file or function carry no information (minified anonymous code, native frames).
  return chosen.filter((f) => (f.filename || f.abs_path || f.module) && (f.function || f.context_line)).slice(-MAX_FRAMES);
}

function defaultComponents(data: ErrorData): { parts: string[]; strategy: 'stacktrace' | 'message' } {
  const primary = data.exceptions[0]!;
  const frames = groupingFrames(primary);
  if (frames.length) return { parts: [primary.type, ...frames.map(frameKey)], strategy: 'stacktrace' };
  return { parts: [primary.type, normalizeMessage(primary.value)], strategy: 'message' };
}

const hash = (parts: string[]) => createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32);

export function groupError(data: ErrorData): Grouping {
  const primary = data.exceptions[0]!;
  const def = defaultComponents(data);
  let fingerprint: string;
  let strategy: Grouping['strategy'];
  if (data.fingerprint?.length) {
    const parts = data.fingerprint.flatMap((p) => (p === '{{default}}' ? def.parts : [`custom:${p}`]));
    fingerprint = hash(parts);
    strategy = 'custom';
  } else {
    fingerprint = hash(def.parts);
    strategy = def.strategy;
  }
  const frames = primary.stacktrace?.frames ?? [];
  const top = [...frames].reverse().find((f) => f.in_app) ?? frames[frames.length - 1];
  const culprit = top ? [normalizeFunction(top.function), normalizeFilename(top.filename ?? top.abs_path) || top.module].filter(Boolean).join(' in ') || null : null;
  const value = primary.value?.split('\n')[0]?.trim();
  return { fingerprint, title: (value ? `${primary.type}: ${value}` : primary.type).slice(0, 500), culprit: culprit?.slice(0, 500) ?? null, strategy };
}
