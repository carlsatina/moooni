// Enforces the core bundle budget from docs/PLAN.md: < 10 KB gzip.
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
const LIMIT = 10 * 1024;
let failed = false;
for (const f of ['dist/index.js', 'dist/moooni.global.js']) {
  const size = gzipSync(readFileSync(new URL(`../${f}`, import.meta.url)), { level: 9 }).length;
  const ok = size <= LIMIT;
  failed ||= !ok;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${f}: ${(size / 1024).toFixed(2)} KB gzip (limit ${LIMIT / 1024} KB)`);
}
process.exit(failed ? 1 : 0);
