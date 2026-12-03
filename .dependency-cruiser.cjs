/** Enforces the package dependency direction documented in docs/PLAN.md §2. */
module.exports = {
  forbidden: [
    // Generated shadcn-vue components re-export from index.ts files their .vue files also import (vendored pattern).
    { name: 'no-circular', severity: 'error', from: { pathNot: '^apps/web/src/components/ui/' }, to: { circular: true } },
    {
      name: 'packages-must-not-import-apps',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'telemetry-schema-is-a-leaf',
      comment: 'SDKs depend on telemetry-schema; it must not pull in anything else from the monorepo.',
      severity: 'error',
      from: { path: '^packages/telemetry-schema/' },
      to: { path: '^(packages|apps)/(?!telemetry-schema/)' },
    },
    {
      name: 'shared-has-no-internal-deps',
      severity: 'error',
      from: { path: '^packages/shared/' },
      to: { path: '^(packages|apps)/(?!shared/)' },
    },
    {
      name: 'storage-drivers-only-in-storage-packages',
      comment: 'Telemetry SQL lives in telemetry-storage/queue (ADR 0002/0003). Apps use the interfaces.',
      severity: 'error',
      from: { path: '^apps/(web)/' },
      to: { path: '^packages/(database|telemetry-storage|queue)/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(node_modules|generated|dist)' },
    tsConfig: { fileName: 'tsconfig.base.json' },
    combinedDependencies: true,
  },
};
