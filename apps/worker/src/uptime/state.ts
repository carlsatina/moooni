/** Monitor status after a check. Pure: the scheduler persists the result. */
export interface MonitorCounters {
  status: string; // up | down | pending | unknown | paused
  consecutiveFailures: number;
  consecutiveOk: number;
  failureThreshold: number;
  recoveryThreshold: number;
}
export interface NextState {
  status: 'up' | 'down' | 'pending';
  consecutiveFailures: number;
  consecutiveOk: number;
  /** A confirmed transition to record (status history) and to alert on. */
  changed: 'up' | 'down' | null;
}

export function nextState(m: MonitorCounters, ok: boolean): NextState {
  if (ok) {
    const consecutiveOk = m.consecutiveOk + 1;
    if (m.status === 'down')
      return consecutiveOk >= Math.max(1, m.recoveryThreshold)
        ? { status: 'up', consecutiveFailures: 0, consecutiveOk, changed: 'up' }
        : { status: 'down', consecutiveFailures: 0, consecutiveOk, changed: null };
    // First observation starts the status history; recovering from "pending" was never an outage.
    return { status: 'up', consecutiveFailures: 0, consecutiveOk, changed: m.status === 'unknown' || m.status === 'paused' ? 'up' : null };
  }
  const consecutiveFailures = m.consecutiveFailures + 1;
  if (m.status === 'down') return { status: 'down', consecutiveFailures, consecutiveOk: 0, changed: null };
  if (consecutiveFailures >= Math.max(1, m.failureThreshold)) return { status: 'down', consecutiveFailures, consecutiveOk: 0, changed: 'down' };
  return { status: 'pending', consecutiveFailures, consecutiveOk: 0, changed: null };
}
