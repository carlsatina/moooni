import { describe, expect, it } from 'vitest';
import { nextState, type MonitorCounters } from '../src/uptime/state.ts';

const run = (start: Partial<MonitorCounters>, checks: boolean[]) => {
  let m: MonitorCounters = { status: 'unknown', consecutiveFailures: 0, consecutiveOk: 0, failureThreshold: 3, recoveryThreshold: 1, ...start };
  const changes: (string | null)[] = [];
  for (const ok of checks) {
    const n = nextState(m, ok);
    changes.push(n.changed);
    m = { ...m, ...n };
  }
  return { status: m.status, changes };
};

describe('monitor state machine', () => {
  it('starts the history with the first result', () => {
    expect(run({}, [true])).toEqual({ status: 'up', changes: ['up'] });
  });
  it('does not go down on a single transient failure (threshold 3)', () => {
    expect(run({ status: 'up' }, [false, true, false, false, true])).toEqual({ status: 'up', changes: [null, null, null, null, null] });
  });
  it('goes down after 3 consecutive failures, once', () => {
    expect(run({ status: 'up' }, [false, false, false, false, false])).toEqual({ status: 'down', changes: [null, null, 'down', null, null] });
  });
  it('recovers after the recovery threshold', () => {
    expect(run({ status: 'down', recoveryThreshold: 2 }, [true, false, true, true])).toEqual({ status: 'up', changes: [null, null, null, 'up'] });
  });
  it('threshold 1 goes down immediately', () => {
    expect(run({ status: 'up', failureThreshold: 1 }, [false])).toEqual({ status: 'down', changes: ['down'] });
  });
});
