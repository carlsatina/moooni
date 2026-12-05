#!/usr/bin/env node
// Fails unless every published npm package carries the version of the release tag: `node scripts/check-release-version.mjs v0.2.0`.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const tag = process.argv[2] ?? '';
const m = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag);
if (!m) {
  console.error(`release tag must look like v1.2.3 or v1.2.3-rc.1, got "${tag}"`);
  process.exit(1);
}
const root = resolve(import.meta.dirname, '..');
let ok = true;
for (const dir of ['packages/sdk-node', 'packages/sdk-browser', 'packages/cli']) {
  const { name, version } = JSON.parse(readFileSync(resolve(root, dir, 'package.json'), 'utf8'));
  if (version !== m[1]) {
    console.error(`${name} is ${version}, the tag says ${m[1]}`);
    ok = false;
  }
}
// The SDKs report their version with every batch; it must be the released one.
for (const file of ['packages/sdk-node/src/transport.ts', 'packages/sdk-browser/src/transport.ts']) {
  const reported = /sdk: \{ name: '[^']+', version: '([^']+)' \}/.exec(readFileSync(resolve(root, file), 'utf8'))?.[1];
  if (reported !== m[1]) {
    console.error(`${file} reports version ${reported ?? '(not found)'}, the tag says ${m[1]}`);
    ok = false;
  }
}
if (!ok) process.exit(1);
console.log(`npm packages match ${tag}`);
