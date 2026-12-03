/** Maintenance windows: one-off, or repeating daily / weekly with the same start time and duration. */
export interface MaintenanceLike {
  startsAt: Date;
  endsAt: Date;
  recurrence: string; // none | daily | weekly
  monitorIds: string[];
  hostIds: string[];
}

const DAY = 86_400_000;

/** Occurrences of a window overlapping [from, to), clipped to it. */
export function occurrences(w: MaintenanceLike, from: Date, to: Date): { from: Date; to: Date }[] {
  const start = w.startsAt.getTime();
  const len = w.endsAt.getTime() - start;
  if (len <= 0) return [];
  const period = w.recurrence === 'daily' ? DAY : w.recurrence === 'weekly' ? 7 * DAY : 0;
  const out: { from: Date; to: Date }[] = [];
  const push = (a: number) => {
    const b = a + len;
    if (b > from.getTime() && a < to.getTime()) out.push({ from: new Date(Math.max(a, from.getTime())), to: new Date(Math.min(b, to.getTime())) });
  };
  if (!period) {
    push(start);
    return out;
  }
  // First occurrence that can overlap `from`; repeats start at startsAt and continue indefinitely.
  let k = Math.max(0, Math.floor((from.getTime() - start - len) / period));
  for (let a = start + k * period; a < to.getTime() && out.length < 1000; a = start + ++k * period) push(a);
  return out;
}

/** Whether the window applies to a monitor / host (empty lists = whole project). */
export function appliesTo(w: MaintenanceLike, target: { monitorId?: string; hostId?: string }): boolean {
  if (!w.monitorIds.length && !w.hostIds.length) return true;
  return (!!target.monitorId && w.monitorIds.includes(target.monitorId)) || (!!target.hostId && w.hostIds.includes(target.hostId));
}

export function inMaintenance(windows: MaintenanceLike[], at: Date, target: { monitorId?: string; hostId?: string }): boolean {
  return windows.some((w) => appliesTo(w, target) && occurrences(w, at, new Date(at.getTime() + 1)).length > 0);
}
