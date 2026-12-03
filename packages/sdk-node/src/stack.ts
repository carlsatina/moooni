import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface Frame {
  filename?: string;
  abs_path?: string;
  module?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
}

const LINE = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
const MAX_FILE = 1024 * 1024;
const cache = new Map<string, string[] | null>();

function lines(path: string): string[] | null {
  if (cache.has(path)) return cache.get(path)!;
  let out: string[] | null = null;
  try {
    if (statSync(path).size <= MAX_FILE) out = readFileSync(path, 'utf8').split('\n');
  } catch {
    out = null;
  }
  if (cache.size >= 100) cache.delete(cache.keys().next().value!);
  cache.set(path, out);
  return out;
}

/** Parses a V8 stack into frames (oldest call first) relative to `root`, optionally with source context. */
export function parseStack(stack: string | undefined, root: string, withContext: boolean): Frame[] {
  if (!stack) return [];
  const frames: Frame[] = [];
  for (const raw of stack.split('\n').slice(1, 101)) {
    const m = LINE.exec(raw);
    if (!m) continue;
    let file = m[2]!;
    if (file.startsWith('file://')) {
      try {
        file = fileURLToPath(file);
      } catch {
        /* keep */
      }
    }
    const internal = file.startsWith('node:') || !file.includes('/');
    const nm = file.lastIndexOf('/node_modules/');
    const inApp = !internal && nm < 0;
    const rel = file.startsWith(root + '/') ? file.slice(root.length + 1) : file;
    const fn = m[1]?.replace(/^async /, '').replace(/^new /, '');
    const f: Frame = {
      filename: nm >= 0 ? file.slice(nm + 1) : rel,
      abs_path: file,
      ...(nm >= 0 ? { module: moduleName(file.slice(nm + 14)) } : {}),
      ...(fn ? { function: fn.slice(0, 256) } : {}),
      lineno: Number(m[3]),
      colno: Number(m[4]),
      in_app: inApp,
    };
    if (withContext && inApp) {
      const src = lines(file);
      const i = f.lineno! - 1;
      if (src && src[i] !== undefined) {
        f.context_line = src[i]!.slice(0, 500);
        f.pre_context = src.slice(Math.max(0, i - 3), i).map((l) => l.slice(0, 500));
        f.post_context = src.slice(i + 1, i + 4).map((l) => l.slice(0, 500));
      }
    }
    frames.push(f);
  }
  return frames.reverse();
}

/** node_modules/@scope/pkg/lib/x.js → @scope/pkg:lib/x */
function moduleName(path: string): string {
  const parts = path.split('/');
  const pkg = parts[0]!.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
  const rest = parts.slice(pkg.split('/').length).join('/').replace(/\.[cm]?js$/, '');
  return `${pkg}:${rest}`;
}

export interface ExceptionPayload {
  type: string;
  value?: string;
  stacktrace?: { frames: Frame[] };
  mechanism?: { type: string; handled?: boolean };
}

export function toExceptions(err: unknown, root: string, withContext: boolean, mechanism: string, handled: boolean): ExceptionPayload[] {
  const out: ExceptionPayload[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur != null; depth++) {
    const mech = depth === 0 ? { mechanism: { type: mechanism, handled } } : {};
    if (cur instanceof Error) {
      const frames = parseStack(cur.stack, root, withContext);
      out.push({ type: (cur.name || 'Error').slice(0, 256), value: String(cur.message).slice(0, 8192), ...(frames.length ? { stacktrace: { frames } } : {}), ...mech });
      cur = (cur as { cause?: unknown }).cause;
    } else {
      let value: string;
      try {
        value = typeof cur === 'string' ? cur : (JSON.stringify(cur) ?? String(cur));
      } catch {
        value = String(cur);
      }
      out.push({ type: mechanism === 'onunhandledrejection' ? 'UnhandledRejection' : 'Error', value: value.slice(0, 8192), ...mech });
      break;
    }
  }
  return out;
}
