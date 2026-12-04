import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgExclusive } from '@moooni/worker';
import { createCtx, type Ctx } from './helpers.ts';

let ctx: Ctx;
beforeAll(async () => {
  ctx = await createCtx();
});
afterAll(() => ctx.close());

describe('worker replicas', () => {
  it('run a periodic job on one replica at a time', async () => {
    const a = pgExclusive(ctx.s.pool);
    const b = pgExclusive(ctx.s.pool); // another worker process (separate connections)
    let release!: () => void;
    const holding = new Promise<void>((r) => (release = r));
    let ranA = 0;
    let ranB = 0;
    const first = a('rollups', async () => {
      ranA++;
      await holding;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(await b('rollups', async () => void ranB++)).toBe(false); // busy: skipped
    expect(await b('maintenance', async () => void ranB++)).toBe(true); // other jobs are independent
    release();
    expect(await first).toBe(true);
    expect(await b('rollups', async () => void ranB++)).toBe(true); // free again
    expect([ranA, ranB]).toEqual([1, 2]);
  });

  it('releases the lock when the job fails', async () => {
    const run = pgExclusive(ctx.s.pool);
    await expect(run('maintenance', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await run('maintenance', async () => {})).toBe(true);
  });
});
