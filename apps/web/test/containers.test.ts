import { describe, expect, it } from 'vitest';
import { hiddenCount, listContainers, type ContainerLike } from '../src/lib/containers.ts';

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
