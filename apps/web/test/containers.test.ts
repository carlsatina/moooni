import { describe, expect, it } from 'vitest';
import { crashed, hiddenCount, listContainers, stateLabel, type ContainerLike } from '../src/lib/containers.ts';

const c = (name: string, state: string, extra: Partial<ContainerLike> = {}): ContainerLike => ({
  name,
  state,
  health: null,
  current: state !== 'removed',
  latest: state === 'running' ? { cpuPct: 1, memUsed: 100 } : null,
  ...extra,
});

describe('server page container list', () => {
  const all = [
    c('old-build', 'exited'),
    c('api', 'running', { latest: { cpuPct: 5, memUsed: 500 } }),
    c('db', 'running', { latest: { cpuPct: 40, memUsed: 900 } }),
    c('cache', 'running', { latest: { cpuPct: 5, memUsed: 800 } }),
    c('worker', 'restarting'),
    c('web', 'running', { health: 'unhealthy' }),
    c('gone', 'removed'),
    c('frozen', 'paused'),
    c('crashed', 'dead'),
    c('new', 'created'),
  ];

  it('by default lists active containers and problems only: problems first, then by CPU, then memory', () => {
    expect(listContainers(all, false).map((x) => x.name)).toEqual(['crashed', 'web', 'worker', 'db', 'cache', 'api', 'frozen']);
    expect(hiddenCount(all)).toBe(3); // exited, removed, created
  });

  it('lists everything when asked, the inactive ones last by name', () => {
    expect(listContainers(all, true).map((x) => x.name)).toEqual(['crashed', 'web', 'worker', 'db', 'cache', 'api', 'frozen', 'gone', 'new', 'old-build']);
  });

  it('treats a removed container as inactive even if its last state was a problem', () => {
    expect(listContainers([c('x', 'restarting', { current: false })], false)).toEqual([]);
  });

  it('does not change the input', () => {
    const input = [c('b', 'running'), c('a', 'running')];
    listContainers(input, true);
    expect(input.map((x) => x.name)).toEqual(['b', 'a']);
  });
});

describe('exit codes', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const ended = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
  const exited = (exitCode: number | null, extra: Partial<ContainerLike> = {}) => c('job', 'exited', { exitCode, finishedAt: ended(1), ...extra });

  it('flags a recent error exit or an out-of-memory kill, not a clean or deliberate stop', () => {
    expect(crashed(exited(1), now)).toBe(true);
    expect(crashed(exited(2), now)).toBe(true);
    expect(crashed(exited(0), now)).toBe(false);
    for (const code of [130, 137, 143]) expect(crashed(exited(code), now), String(code)).toBe(false); // docker stop / kill
    expect(crashed(exited(137, { oomKilled: true }), now)).toBe(true);
    expect(crashed(exited(null), now)).toBe(false); // older agents do not report it
  });

  it('ignores failures older than 24 h and containers no longer present', () => {
    expect(crashed(exited(1, { finishedAt: ended(25) }), now)).toBe(false);
    expect(crashed(exited(1, { finishedAt: ended(23) }), now)).toBe(true);
    expect(crashed(exited(1, { current: false }), now)).toBe(false);
  });

  it('keeps a crashed container visible and first; a cleanly exited one stays behind the filter', () => {
    const list = [c('api', 'running'), c('migrate', 'exited', { exitCode: 0, finishedAt: new Date().toISOString() }), c('worker', 'exited', { exitCode: 1, finishedAt: new Date().toISOString() })];
    expect(listContainers(list, false).map((x) => x.name)).toEqual(['worker', 'api']);
    expect(hiddenCount(list)).toBe(1);
  });

  it('labels the outcome', () => {
    expect(stateLabel(exited(1))).toBe('exited (1)');
    expect(stateLabel(exited(137, { oomKilled: true }))).toBe('exited · out of memory');
    expect(stateLabel(exited(null))).toBe('exited');
    expect(stateLabel(c('web', 'running', { health: 'healthy' }))).toBe('running · healthy');
    expect(stateLabel(c('gone', 'removed', { exitCode: 1 }))).toBe('removed');
  });
});
