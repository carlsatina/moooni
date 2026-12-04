// Copies the documentation into site/content/, keeping each file's repository path so relative links between
// the markdown files keep working. The repository stays the single source: never edit site/content/.
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const out = resolve(import.meta.dirname, '../content');

/** Pages of the site. Everything else a page links to is linked on GitHub instead (see .vitepress/config.ts). */
export const SOURCES = [
  'docs',
  'packages/sdk-browser/README.md',
  'packages/sdk-node/README.md',
  'packages/cli/README.md',
  'agents/infrastructure-go/README.md',
];
/** Internal working documents: not published. */
const SKIP = new Set(['docs/PLAN.md', 'docs/PROGRESS.md', 'docs/openapi.json']);

rmSync(out, { recursive: true, force: true });
for (const src of SOURCES) {
  const from = join(root, src);
  if (!existsSync(from)) throw new Error(`missing documentation source: ${src}`);
  mkdirSync(dirname(join(out, src)), { recursive: true });
  cpSync(from, join(out, src), {
    recursive: true,
    // Markdown only; directories are walked.
    filter: (f) => !SKIP.has(f.slice(root.length + 1)) && (statSync(f).isDirectory() || f.endsWith('.md')),
  });
}
cpSync(resolve(import.meta.dirname, '../home.md'), join(out, 'index.md'));
cpSync(resolve(import.meta.dirname, '../public'), join(out, 'public'), { recursive: true });
console.log(`collected documentation into ${out}`);
