import { storage, uuid } from './util';

const KEY = 'moooni:sid';
const IDLE_MS = 30 * 60 * 1000;

/**
 * Cookie-free session id: lives in sessionStorage (per tab, never sent to other sites),
 * rotates after 30 minutes of inactivity. Falls back to memory when storage is unavailable.
 */
export class Sessions {
  #mem: { id: string; last: number } | null = null;

  current(now = Date.now()): string {
    const s = storage('session');
    let rec = this.#mem;
    if (s) {
      try {
        rec = JSON.parse(s.getItem(KEY) ?? 'null') as { id: string; last: number } | null;
      } catch {
        rec = null;
      }
    }
    if (!rec || typeof rec.id !== 'string' || now - rec.last > IDLE_MS) rec = { id: uuid(), last: now };
    rec.last = now;
    this.#mem = rec;
    try {
      s?.setItem(KEY, JSON.stringify(rec));
    } catch {
      /* ignore */
    }
    return rec.id;
  }
}
