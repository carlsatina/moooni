/** Stack parsing, breadcrumbs and global error instrumentation for the browser SDK. */

export interface Frame {
  filename?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}
export interface ExceptionPayload {
  type: string;
  value?: string;
  stacktrace?: { frames: Frame[] };
  mechanism?: { type: string; handled?: boolean };
}
export interface Breadcrumb {
  timestamp: string;
  category: string;
  level?: string;
  message?: string;
  data?: Record<string, unknown>;
}

// "    at fn (https://x/app.js:1:2)", "    at https://x/app.js:1:2", "    at async fn (…)"
const CHROME = /^\s*at (?:(.+?) \()?((?:[a-z][\w+.-]*:\/\/|\/|[a-z]:\\|webpack|blob:|<anonymous>)[^)]*?):(\d+):(\d+)\)?\s*$/i;
// "fn@https://x/app.js:1:2" (Firefox, Safari)
const GECKO = /^\s*(.*?)@(.*?):(\d+):(\d+)\s*$/;

export function parseStack(stack: string | undefined, origin: string): Frame[] {
  if (!stack) return [];
  const frames: Frame[] = [];
  for (const line of stack.split('\n').slice(0, 100)) {
    const m = CHROME.exec(line) ?? GECKO.exec(line);
    if (!m) continue;
    const filename = m[2]!;
    const fn = (m[1] ?? '').replace(/^async /, '') || undefined;
    frames.push({
      filename: scrubUrl(filename),
      ...(fn ? { function: fn.slice(0, 256) } : {}),
      lineno: Number(m[3]),
      colno: Number(m[4]),
      in_app: !!origin && filename.startsWith(origin) && !/\/node_modules\/|\/~\/|extension:\/\//.test(filename),
    });
  }
  // Wire format: oldest call first, throwing frame last.
  return frames.reverse();
}

const SENSITIVE = /pass|secret|token|api[-_]?key|auth|session|card|cvv|ssn/i;
/** Drops values of sensitive query parameters; the server scrubs again. */
export function scrubUrl(u: string): string {
  return u.replace(/([?&;])([^=&#]+)=([^&#]*)/g, (m, sep: string, k: string) => (SENSITIVE.test(k) ? `${sep}${k}=[Filtered]` : m));
}

export function toExceptions(err: unknown, origin: string, mechanism: string, handled: boolean): ExceptionPayload[] {
  const out: ExceptionPayload[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur != null; depth++) {
    if (cur instanceof Error || (typeof cur === 'object' && cur !== null && 'message' in cur && 'stack' in cur)) {
      const e = cur as Error & { cause?: unknown };
      const frames = parseStack(e.stack, origin);
      out.push({
        type: (e.name || e.constructor?.name || 'Error').slice(0, 256),
        value: String(e.message ?? '').slice(0, 8192),
        ...(frames.length ? { stacktrace: { frames } } : {}),
        ...(depth === 0 ? { mechanism: { type: mechanism, handled } } : {}),
      });
      cur = e.cause;
    } else {
      let value: string;
      try {
        value = typeof cur === 'string' ? cur : JSON.stringify(cur) ?? String(cur);
      } catch {
        value = String(cur);
      }
      out.push({ type: mechanism === 'onunhandledrejection' ? 'UnhandledRejection' : 'Error', value: value.slice(0, 8192), ...(depth === 0 ? { mechanism: { type: mechanism, handled } } : {}) });
      break;
    }
  }
  return out;
}

export class Breadcrumbs {
  readonly #max: number;
  #items: Breadcrumb[] = [];
  constructor(max = 30) {
    this.#max = max;
  }
  add(b: Omit<Breadcrumb, 'timestamp'>): void {
    this.#items.push({ timestamp: new Date().toISOString(), ...b, ...(b.message ? { message: scrubUrl(b.message).slice(0, 1024) } : {}) });
    if (this.#items.length > this.#max) this.#items.shift();
  }
  snapshot(): Breadcrumb[] {
    return this.#items.slice();
  }
}

/** Short, non-identifying description of a clicked element: tag#id.class[name]. */
export function describeElement(el: Element | null): string {
  if (!el || !el.tagName) return '';
  const tag = el.tagName.toLowerCase();
  const id = el.id ? `#${el.id}` : '';
  const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
  const name = el.getAttribute('name') ? `[name=${el.getAttribute('name')}]` : '';
  return `${tag}${id}${cls}${name}`.slice(0, 200);
}
