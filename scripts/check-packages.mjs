#!/usr/bin/env node
// Builds and packs every published npm package exactly as `pnpm publish` would, installs each tarball into an empty
// project and loads it (ESM, CommonJS, types, CLI). Run before tagging a release: `node scripts/check-packages.mjs`.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
/**
 * Starting the Node SDK, not only loading it: init() swallows its own errors (debug logs them), so a build that loads
 * but cannot start (v0.1.0's CommonJS build: createRequire(import.meta.url) with import.meta.url undefined) only shows
 * up here. Fails on an "init failed" warning or when node:http was not instrumented.
 */
const startNode = (load, http) => `const warn = []; console.warn = (...a) => warn.push(a.join(" "));
${load}
M.init({ endpoint: "http://127.0.0.1:9", apiKey: "mk_srv_check", debug: true });
if (warn.some((w) => w.includes("init failed"))) { console.error(warn.join("\\n")); process.exit(1); }
if (!${http}.__moooni) { console.error("node:http not instrumented"); process.exit(1); }
process.exit(0);`;
const PACKAGES = [
  { dir: 'packages/sdk-node', esm: 'import m from "@moooni/node"; if (typeof m.init !== "function") throw new Error("no init");', cjs: true, types: 'dist/index.d.ts',
    start: {
      esm: startNode('const { default: M } = await import("@moooni/node");', '(await import("node:http")).default'),
      cjs: startNode('const M = require("@moooni/node").default;', 'require("node:http")'),
    } },
  { dir: 'packages/sdk-browser', esm: 'import m from "@moooni/browser"; if (typeof m.init !== "function") throw new Error("no init");', cjs: true, types: 'dist/index.d.ts', also: ['dist/moooni.global.js'] },
  { dir: 'packages/cli', esm: 'import { findSourceMaps } from "@moooni/cli"; if (typeof findSourceMaps !== "function") throw new Error("no findSourceMaps");', bin: 'moooni-cli', types: 'dist/sourcemaps.d.ts' },
];
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exitCode = 1;
};

const out = mkdtempSync(join(tmpdir(), 'moooni-pack-'));
for (const p of PACKAGES) {
  const pkg = JSON.parse(readFileSync(join(root, p.dir, 'package.json'), 'utf8'));
  run('pnpm', ['--filter', pkg.name, 'build']);
  const before = new Set(readdirSync(out));
  run('pnpm', ['pack', '--pack-destination', out], join(root, p.dir));
  const tgz = join(out, readdirSync(out).find((f) => !before.has(f)));
  const files = run('tar', ['-tzf', tgz]).trim().split('\n').map((f) => f.replace(/^package\//, ''));
  const manifest = JSON.parse(run('tar', ['-xzOf', tgz, 'package/package.json']));

  for (const f of ['package.json', 'README.md', 'LICENSE', p.types, ...(p.also ?? [])]) if (!files.includes(f)) fail(`${pkg.name}: ${f} missing from the tarball`);
  for (const f of files) if (/^(src|test|scripts)\//.test(f) || (/\.ts$/.test(f) && !/\.d\.c?ts$/.test(f)) || /tsconfig|tsup\.config/.test(f)) fail(`${pkg.name}: ${f} must not be published`);
  const entryPoints = JSON.stringify([manifest.exports, manifest.main, manifest.module, manifest.types, manifest.bin]);
  if (/\.\/src\//.test(entryPoints)) fail(`${pkg.name}: entry points still point at src/: ${entryPoints}`);
  if (/workspace:/.test(JSON.stringify(manifest.dependencies ?? {}))) fail(`${pkg.name}: workspace dependency in the published manifest`);
  if (manifest.publishConfig?.access !== 'public') fail(`${pkg.name}: publishConfig.access must be public`);

  // Install the tarball into an empty project, offline (the packages have no runtime dependencies).
  const app = mkdtempSync(join(tmpdir(), 'moooni-consumer-'));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
  run('npm', ['install', tgz, '--offline', '--no-audit', '--no-fund', '--ignore-scripts'], app);
  run('node', ['--input-type=module', '-e', p.esm], app);
  if (p.cjs) run('node', ['--input-type=commonjs', '-e', `const m = require(${JSON.stringify(pkg.name)}); if (!m) throw new Error("empty");`], app);
  if (p.start) {
    for (const [type, code] of Object.entries(p.start)) {
      try {
        run('node', [`--input-type=${type === 'esm' ? 'module' : 'commonjs'}`, '-e', code], app);
      } catch (err) {
        fail(`${pkg.name}: init() fails in ${type === 'esm' ? 'ESM' : 'CommonJS'}: ${(err.stderr || err.message).trim().split('\n')[0]}`);
      }
    }
  }
  if (p.bin) {
    const help = run(join(app, 'node_modules', '.bin', p.bin), ['--help'], app);
    if (!/sourcemaps/.test(help)) fail(`${pkg.name}: unexpected --help output`);
  }
  console.log(`✓ ${pkg.name}@${manifest.version}: ${files.length} files, installs, loads${p.start ? ' and starts (ESM, CommonJS)' : ''}`);
}
if (process.exitCode) console.error('package check failed');
