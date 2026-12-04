/** Monthly usage reports (ADR 0032): pure helpers shared by the API and the billing hook. */

export interface UsageReportRow {
  projectId: string;
  day: string;
  eventType: string;
  events: number;
}

export interface UsageSummary {
  events: number;
  byEventType: Record<string, number>;
  projects: { projectId: string; events: number; byEventType: Record<string, number> }[];
  daily: { day: string; events: number }[];
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** First and last UTC day of a `YYYY-MM` month; null when malformed. */
export function monthRange(month: string): { from: string; to: string } | null {
  const m = MONTH.exec(month);
  if (!m) return null;
  const last = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

/** The `YYYY-MM` month before the one containing `now` (UTC). */
export function previousMonth(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

const add = (o: Record<string, number>, k: string, n: number) => (o[k] = (o[k] ?? 0) + n);

/** Totals by event type, project (largest first) and day. */
export function summarizeUsage(rows: UsageReportRow[]): UsageSummary {
  const byEventType: Record<string, number> = {};
  const projects = new Map<string, { projectId: string; events: number; byEventType: Record<string, number> }>();
  const daily = new Map<string, number>();
  let events = 0;
  for (const r of rows) {
    events += r.events;
    add(byEventType, r.eventType, r.events);
    const p = projects.get(r.projectId) ?? { projectId: r.projectId, events: 0, byEventType: {} };
    p.events += r.events;
    add(p.byEventType, r.eventType, r.events);
    projects.set(r.projectId, p);
    daily.set(r.day, (daily.get(r.day) ?? 0) + r.events);
  }
  return {
    events,
    byEventType,
    projects: [...projects.values()].sort((a, b) => b.events - a.events || a.projectId.localeCompare(b.projectId)),
    daily: [...daily.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, n]) => ({ day, events: n })),
  };
}

/** RFC 4180 CSV; cells that a spreadsheet would run as a formula are prefixed with `'`. */
export function toCsv(header: string[], rows: (string | number | null)[][]): string {
  const cell = (v: string | number | null) => {
    let s = v === null ? '' : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
