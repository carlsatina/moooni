import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script, createContext } from 'node:vm';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { FsArtifactStore } from '@moooni/telemetry-storage';
import type { ErrorData, NormalizedEvent, StackFrame } from '@moooni/telemetry-schema';
import { SourceMapSymbolicator, artifactNames, cleanSource, looksMinified, type SourceMapRef } from '../src/errors/sourcemaps.ts';
import { groupError } from '../src/errors/fingerprint.ts';

const ORIGIN = 'https://shop.test';

/** V8 stack → wire frames (oldest first), as the browser SDK sends them (its parser is covered by its own tests). */
function parseStack(stack: string | undefined, origin: string): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const l of (stack ?? '').split('\n')) {
    const m = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(l);
    if (m) frames.push({ filename: m[2]!, ...(m[1] ? { function: m[1] } : {}), lineno: +m[3]!, colno: +m[4]!, in_app: m[2]!.startsWith(origin) });
  }
  return frames.reverse();
}
const BUNDLE_URL = `${ORIGIN}/assets/app-3f9a1c2b.js`;

/** Builds the fixture app minified with a source map, runs it, and captures the error like the browser SDK would. */
async function minifiedError() {
  const out = await build({
    absWorkingDir: join(import.meta.dirname, 'fixtures/sourcemap'),
    entryPoints: ['src/checkout.ts'],
    bundle: true,
    minify: true,
    sourcemap: 'external',
    format: 'iife',
    globalName: 'App',
    write: false,
    outdir: 'out',
    sourceRoot: '',
  });
  const js = out.outputFiles.find((f) => f.path.endsWith('.js'))!.text;
  const map = out.outputFiles.find((f) => f.path.endsWith('.map'))!.text;
  const ctx = createContext({});
  new Script(js, { filename: BUNDLE_URL }).runInContext(ctx);
  let err: Error | undefined;
  try {
    new Script('App.onPayClicked()', { filename: `${ORIGIN}/index.html` }).runInContext(ctx);
  } catch (e) {
    err = e as Error;
  }
  const frames = parseStack(err!.stack, ORIGIN).filter((f) => f.filename === BUNDLE_URL);
  return { map, frames, message: err!.message, type: err!.name };
}

function setup(map: string, names: string[] = ['~/assets/app-3f9a1c2b.js']) {
  const store = new FsArtifactStore(mkdtempSync(join(tmpdir(), 'moooni-art-')));
  const lookups: string[][] = [];
  const refs: SourceMapRef[] = names.map((name) => ({ name, storageKey: 'o/p/sourcemaps/1.map' }));
  const sym = new SourceMapSymbolicator(async (_p, _r, n) => {
    lookups.push(n);
    return refs.filter((r) => n.includes(r.name));
  }, store);
  return { sym, lookups, ready: store.put('o/p/sourcemaps/1.map', Buffer.from(map)) };
}

const event = (release: string | null) => ({ projectId: 'p', release }) as unknown as NormalizedEvent;

describe('source map symbolication (fixture bundle built with esbuild)', () => {
  it('resolves minified frames to original files, lines, functions and source context', async () => {
    const { map, frames, type, message } = await minifiedError();
    // Sanity: the captured frames really are minified (one line, large columns).
    expect(frames.length).toBeGreaterThanOrEqual(3);
    expect(new Set(frames.map((f) => f.lineno))).toEqual(new Set([1]));

    const { sym, ready } = setup(map);
    await ready;
    const data: ErrorData = { exceptions: [{ type, value: message, stacktrace: { frames } }] };
    const out = await sym.symbolicate(event('1.0.0'), data);
    const got = out.exceptions[0]!.stacktrace!.frames.map((f) => [f.filename, f.lineno, f.function, f.context_line?.trim()]);
    expect(got).toEqual([
      // Outermost frame: its caller (index.html) has no map, so there is no original name to recover.
      ['src/checkout.ts', 9, undefined, 'return checkout(['],
      ['src/checkout.ts', 4, 'checkout', 'const amount = totalOf(items);'],
      ['src/cart.ts', 10, 'totalOf', 'throw new RangeError(`negative price for ${item.sku}`);'],
    ]);
    const top = out.exceptions[0]!.stacktrace!.frames.at(-1)!;
    expect(top.pre_context?.map((l) => l.trim())).toEqual(['let total = 0;', 'for (const item of items) {', 'if (item.price < 0) {']);
    expect(top.abs_path).toBe(BUNDLE_URL);
    expect(top.in_app).toBe(true);
  });

  it('groups the same error from two different minified builds into one issue', async () => {
    const a = await minifiedError();
    const { sym, ready } = setup(a.map);
    await ready;
    const data = (frames: typeof a.frames): ErrorData => ({ exceptions: [{ type: a.type, value: a.message, stacktrace: { frames } }] });
    const symbolicated = await sym.symbolicate(event('1.0.0'), data(a.frames));
    // A rebuild with different minified names/columns but the same sources → same original frames → same fingerprint.
    const shifted = a.frames.map((f, i) => ({ ...f, function: `Object.${'qrst'[i % 4]}` }));
    const symbolicated2 = await sym.symbolicate(event('1.0.0'), data(shifted));
    expect(groupError(symbolicated).fingerprint).toBe(groupError(symbolicated2).fingerprint);
    expect(groupError(symbolicated).culprit).toContain('src/cart.ts');
  });

  it('leaves frames untouched without a release or a matching map, and caches negative lookups', async () => {
    const { map, frames, type, message } = await minifiedError();
    const { sym, lookups, ready } = setup(map, ['~/assets/other.js']);
    await ready;
    const data: ErrorData = { exceptions: [{ type, value: message, stacktrace: { frames } }] };
    expect(await sym.symbolicate(event(null), data)).toEqual(data);
    expect(await sym.symbolicate(event('1.0.0'), data)).toEqual(data);
    await sym.symbolicate(event('1.0.0'), data);
    expect(lookups).toHaveLength(1);
  });

  it('survives a corrupt map', async () => {
    const { frames, type, message } = await minifiedError();
    const { sym, ready } = setup('{not json');
    await ready;
    const data: ErrorData = { exceptions: [{ type, value: message, stacktrace: { frames } }] };
    expect(await sym.symbolicate(event('1.0.0'), data)).toEqual(data);
  });

  it('derives artifact names and cleans source paths', () => {
    expect(artifactNames('https://cdn.test/assets/app.js?v=2#x')).toEqual(['https://cdn.test/assets/app.js', '~/assets/app.js']);
    expect(cleanSource('webpack://my-app/./src/a.ts')).toBe('src/a.ts');
    expect(cleanSource('../../src/a.ts')).toBe('src/a.ts');
    expect(looksMinified('Object.k')).toBe(true);
    expect(looksMinified('checkout')).toBe(false);
    expect(cleanSource('../node_modules/.pnpm/vue@3/node_modules/vue/dist/vue.js')).toBe('node_modules/vue/dist/vue.js');
  });
});
