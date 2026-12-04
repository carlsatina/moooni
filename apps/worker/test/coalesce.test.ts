import { describe, expect, it } from 'vitest';
import { coalesce } from '../src/coalesce.ts';

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('coalesce', () => {
  it('collapses calls made during a run into one follow-up run per key', async () => {
    const runs: string[] = [];
    const f = coalesce(async (k: string) => { runs.push(k); await tick(); });
    await Promise.all([...Array.from({ length: 500 }, () => f('a')), f('b'), f('b')]);
    expect(runs.filter((k) => k === 'a')).toHaveLength(2);
    expect(runs.filter((k) => k === 'b')).toHaveLength(2);
  });

  it('settles every caller after a run that started after its call', async () => {
    let version = 0;
    const seen: number[] = [];
    const f = coalesce(async () => { seen.push(version); await tick(); });
    const first = f('k');
    version = 1; // changed after the first run already read it
    const second = f('k');
    await Promise.all([first, second]);
    expect(seen).toEqual([0, 1]);
    await f('k'); // idle again: a fresh run
    expect(seen).toEqual([0, 1, 1]);
  });

  it('a failed run rejects its own callers but still runs the follow-up', async () => {
    let n = 0;
    const f = coalesce(async () => { n++; await tick(); if (n === 1) throw new Error('boom'); });
    const a = f('k');
    const b = f('k');
    await expect(a).rejects.toThrow('boom');
    await expect(b).resolves.toBeUndefined();
    expect(n).toBe(2);
  });
});
