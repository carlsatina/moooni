export function uuid(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = (Math.random() * 256) | 0;
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function storage(kind: 'local' | 'session'): Storage | null {
  try {
    const s = kind === 'local' ? globalThis.localStorage : globalThis.sessionStorage;
    const k = '__moooni_probe';
    s.setItem(k, '1');
    s.removeItem(k);
    return s;
  } catch {
    return null;
  }
}

/** Flat, bounded copy of user-supplied properties. */
export function cleanProps(p: Record<string, unknown> | undefined, max = 32): Record<string, unknown> | undefined {
  if (!p) return undefined;
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const k in p) {
    if (n++ >= max) break;
    const v = p[k];
    if (v === undefined || typeof v === 'function') continue;
    out[k.slice(0, 128)] = typeof v === 'string' ? v.slice(0, 1024) : typeof v === 'object' && v !== null ? JSON.stringify(v).slice(0, 1024) : v;
  }
  return out;
}
