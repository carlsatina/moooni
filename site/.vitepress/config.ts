import { existsSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { defineConfig } from 'vitepress';

const REPO = 'https://github.com/carlsatina/moooni';
const contentDir = resolve(import.meta.dirname, '../content');

/**
 * Links in the docs are relative repository paths. Those that point at another page of the site stay as they are;
 * the rest (source files, openapi.json, internal planning documents) open on GitHub.
 */
function repoLinks(md: { core: { ruler: { push(name: string, rule: (state: any) => void): void } } }) {
  md.core.ruler.push('moooni_repo_links', (state) => {
    const file: string | undefined = state.env?.path;
    if (!file) return;
    const fromDir = relative(contentDir, dirname(file));
    for (const block of state.tokens) {
      for (const t of block.children ?? []) {
        if (t.type !== 'link_open') continue;
        const href: string = t.attrGet('href') ?? '';
        if (!href || /^([a-z]+:|#|\/)/i.test(href)) continue;
        const [path] = href.split('#') as [string];
        const target = join(contentDir, fromDir, path);
        if (path.endsWith('.md') && existsSync(target)) continue;
        const repoPath = posix.normalize(posix.join(fromDir.split('\\').join('/'), path));
        const kind = existsSync(join(contentDir, '..', '..', repoPath)) && statSync(join(contentDir, '..', '..', repoPath)).isDirectory() ? 'tree' : 'blob';
        t.attrSet('href', `${REPO}/${kind}/main/${repoPath}${href.slice(path.length)}`);
        t.attrSet('target', '_blank');
        t.attrSet('rel', 'noreferrer');
      }
    }
  });
}

export default defineConfig({
  title: 'Moooni',
  description: 'Self-hosted monitoring: errors, logs, website analytics, servers, uptime and alerts in one place.',
  lang: 'en',
  // GitHub Pages project sites live under /<repo>/: SITE_BASE=/moooni/ pnpm --filter @moooni/site build
  base: process.env.SITE_BASE ?? '/',
  srcDir: 'content',
  cleanUrls: true,
  // Links to http://localhost:3000 in the self-hosting guide are instructions, not pages.
  ignoreDeadLinks: 'localhostLinks',
  lastUpdated: false,
  rewrites: {
    'docs/README.md': 'docs/index.md',
    'docs/adr/README.md': 'docs/adr/index.md',
    'packages/:pkg/README.md': 'packages/:pkg/index.md',
    'agents/:agent/README.md': 'agents/:agent/index.md',
  },
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: `${process.env.SITE_BASE ?? '/'}moon.svg` }]],
  markdown: { config: (md) => repoLinks(md as never) },
  themeConfig: {
    logo: '/moon.svg',
    nav: [
      { text: 'Add to your web app', link: '/docs/guides/web-app-integration' },
      { text: 'Deploy', link: '/docs/guides/self-hosting' },
      { text: 'Docs', link: '/docs/' },
      { text: 'GitHub', link: REPO },
    ],
    search: { provider: 'local' },
    outline: { level: [2, 3] },
    sidebar: [
      {
        text: 'Run it',
        items: [
          { text: 'Self-hosting', link: '/docs/guides/self-hosting' },
          { text: 'Deploy on Dokploy', link: '/docs/guides/dokploy' },
          { text: 'Production deployment', link: '/docs/guides/production' },
          { text: 'Production checklist', link: '/docs/guides/production-checklist' },
          { text: 'Configuration', link: '/docs/guides/configuration' },
          { text: 'Operations runbook', link: '/docs/guides/operations' },
          { text: 'Backup and restore', link: '/docs/guides/backup-restore' },
          { text: 'Upgrading', link: '/docs/guides/upgrading' },
        ],
      },
      {
        text: 'Send data',
        items: [
          { text: 'Add Moooni to your web app', link: '/docs/guides/web-app-integration' },
          { text: 'SDKs and integrations', link: '/docs/guides/sdks' },
          { text: 'Browser SDK', link: '/packages/sdk-browser/' },
          { text: 'Node.js SDK', link: '/packages/sdk-node/' },
          { text: 'ASP.NET, Java, Python, Go (OpenTelemetry)', link: '/docs/guides/opentelemetry' },
          { text: 'Working with issues', link: '/docs/guides/issues' },
          { text: 'Public status pages', link: '/docs/guides/status-pages' },
          { text: 'Website analytics', link: '/docs/guides/website-analytics' },
          { text: 'Source maps', link: '/docs/guides/source-maps' },
          { text: 'CLI', link: '/packages/cli/' },
          { text: 'Infrastructure agent', link: '/docs/guides/agent' },
          { text: 'Agent reference', link: '/agents/infrastructure-go/' },
          { text: 'Telemetry protocol', link: '/docs/protocol/telemetry-v1' },
        ],
      },
      {
        text: 'Build on it',
        items: [
          { text: 'REST API', link: '/docs/guides/api' },
          { text: 'Security model', link: '/docs/security' },
          { text: 'Releasing', link: '/docs/guides/releasing' },
          { text: 'Decisions (ADRs)', link: '/docs/adr/' },
        ],
      },
    ],
    footer: { message: 'Moooni: self-hosted monitoring. The SDKs are MIT licensed.' },
  },
  vite: { server: { host: 'localhost' } },
});
