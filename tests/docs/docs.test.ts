import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Keeps the documentation honest: settings, links and the ADR index follow the code. */
const root = resolve(import.meta.dirname, '../..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

function markdownFiles(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((f) => {
    const p = join(dir, f);
    if (['node_modules', 'dist', 'reports'].includes(f)) return [];
    if (statSync(join(root, p)).isDirectory()) return markdownFiles(p);
    return f.endsWith('.md') ? [p] : [];
  });
}

/** Every environment variable the server reads (`packages/shared/src/config.ts`). */
function configVariables(): string[] {
  const src = read('packages/shared/src/config.ts');
  const names = new Set<string>();
  for (const m of src.matchAll(/(?:int|bool)\(env, '([A-Z0-9_]+)'/g)) names.add(m[1]!);
  for (const m of src.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)) names.add(m[1]!);
  return [...names].sort();
}

/** GitHub's heading anchors: lower case, punctuation removed, spaces to hyphens. */
const slug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
function anchors(file: string): Set<string> {
  const out = new Set<string>();
  let inCode = false;
  for (const line of read(file).split('\n')) {
    if (line.startsWith('```')) inCode = !inCode;
    const m = !inCode && /^#{1,6}\s+(.*)$/.exec(line);
    if (m) out.add(slug(m[1]!));
  }
  return out;
}

describe('documentation', () => {
  it('documents every setting in the configuration reference and .env.example', () => {
    const vars = configVariables();
    expect(vars.length).toBeGreaterThan(60);
    const reference = read('docs/guides/configuration.md');
    const example = read('.env.example');
    expect(vars.filter((v) => !reference.includes(`\`${v}\``))).toEqual([]);
    expect(vars.filter((v) => !new RegExp(`^#?\\s*${v}=`, 'm').test(example))).toEqual([]);
  });

  it('has no broken relative links or anchors', () => {
    const files = ['README.md', ...markdownFiles('docs'), ...markdownFiles('packages'), ...markdownFiles('agents')];
    const broken: string[] = [];
    for (const file of files) {
      const text = read(file).replace(/```[\s\S]*?```/g, '');
      for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1]!;
        if (/^(https?:|mailto:)/.test(target)) continue;
        const [path, anchor] = target.split('#') as [string, string | undefined];
        const resolved = path ? resolve(root, dirname(file), path) : join(root, file);
        if (!existsSync(resolved)) {
          broken.push(`${file}: ${target}`);
          continue;
        }
        if (anchor && resolved.endsWith('.md') && !anchors(relative(root, resolved)).has(anchor)) broken.push(`${file}: ${target} (no such heading)`);
      }
    }
    expect(broken).toEqual([]);
  });

  it('website sidebar and navigation point at real pages, and list every guide', () => {
    const config = read('site/.vitepress/config.ts');
    const links = [...config.matchAll(/link: '(\/[^']*)'/g)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(20);
    // Site URL → repository file (see `rewrites` in the config: README.md files become section index pages).
    const source = (link: string) => (link.endsWith('/') ? `${link.slice(1)}README.md` : `${link.slice(1)}.md`);
    expect(links.filter((l) => !existsSync(join(root, source(l))))).toEqual([]);
    const guides = readdirSync(join(root, 'docs/guides')).filter((f) => f.endsWith('.md'));
    expect(guides.filter((g) => !links.includes(`/docs/guides/${g.slice(0, -3)}`))).toEqual([]);
  });

  it('lists every ADR in the index', () => {
    const index = read('docs/adr/README.md');
    const missing = readdirSync(join(root, 'docs/adr'))
      .filter((f) => /^\d{4}-.*\.md$/.test(f))
      .filter((f) => !index.includes(`| ${f.slice(0, 4)} |`));
    expect(missing).toEqual([]);
  });
});
