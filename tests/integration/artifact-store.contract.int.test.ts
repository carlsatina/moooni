import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import { FsArtifactStore, S3ArtifactStore, type ArtifactStore } from '@moooni/telemetry-storage';

/**
 * One contract for every ArtifactStore (ADR 0011 / 0024). The S3 suite runs against an S3-compatible server when
 * TEST_S3_ENDPOINT (+ TEST_S3_ACCESS_KEY_ID / TEST_S3_SECRET_ACCESS_KEY) is set. Each test creates its own bucket,
 * unless TEST_S3_BUCKET names an existing one (for tokens limited to one bucket, such as Cloudflare R2's): then each
 * test works under its own random prefix there, removed afterwards. TEST_S3_REGION defaults to us-east-1 (R2: auto).
 */
const stores: { name: string; make(): Promise<ArtifactStore> }[] = [
  { name: 'filesystem', make: async () => new FsArtifactStore(mkdtempSync(join(tmpdir(), 'moooni-artifacts-'))) },
];
const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const c of cleanups) await c();
});
const endpoint = process.env.TEST_S3_ENDPOINT;
if (endpoint) {
  const creds = { accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? '' };
  const region = process.env.TEST_S3_REGION || 'us-east-1';
  const existing = process.env.TEST_S3_BUCKET;
  stores.push({
    name: 's3',
    async make() {
      const id = randomUUID().slice(0, 8);
      if (existing) {
        const prefix = `moooni-test-${id}`;
        cleanups.push(() => new S3ArtifactStore({ bucket: existing, region, endpoint, ...creds, prefix }).deletePrefix('install-a'));
        return new S3ArtifactStore({ bucket: existing, region, endpoint, ...creds, prefix: `${prefix}/install-a` });
      }
      const bucket = `moooni-test-${id}`;
      await new S3Client({ region, endpoint, forcePathStyle: true, credentials: creds }).send(new CreateBucketCommand({ Bucket: bucket }));
      return new S3ArtifactStore({ bucket, region, endpoint, ...creds, prefix: 'install-a' });
    },
  });
}

describe.each(stores)('ArtifactStore contract: $name', (d) => {
  it('stores, reads, overwrites and deletes artifacts', async () => {
    const st = await d.make();
    const data = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 256)); // binary, > one chunk
    await st.put('org1/proj1/sourcemaps/a.map', data);
    expect(Buffer.compare((await st.get('org1/proj1/sourcemaps/a.map'))!, data)).toBe(0);
    await st.put('org1/proj1/sourcemaps/a.map', Buffer.from('v2'));
    expect((await st.get('org1/proj1/sourcemaps/a.map'))!.toString()).toBe('v2');
    expect(await st.get('org1/proj1/sourcemaps/missing.map')).toBeNull();
    await st.delete('org1/proj1/sourcemaps/a.map');
    expect(await st.get('org1/proj1/sourcemaps/a.map')).toBeNull();
    await st.delete('org1/proj1/sourcemaps/a.map'); // deleting twice is fine
  });

  it('deletes a prefix without touching neighbours (project and organization deletion)', async () => {
    const st = await d.make();
    for (let i = 0; i < 5; i++) await st.put(`org1/proj1/sourcemaps/${i}.map`, Buffer.from(String(i)));
    await st.put('org1/proj10/sourcemaps/x.map', Buffer.from('neighbour with a common name prefix'));
    await st.put('org2/proj1/sourcemaps/y.map', Buffer.from('other org'));
    await st.deletePrefix('org1/proj1');
    for (let i = 0; i < 5; i++) expect(await st.get(`org1/proj1/sourcemaps/${i}.map`)).toBeNull();
    expect(await st.get('org1/proj10/sourcemaps/x.map')).not.toBeNull();
    await st.deletePrefix('org1');
    expect(await st.get('org1/proj10/sourcemaps/x.map')).toBeNull();
    expect((await st.get('org2/proj1/sourcemaps/y.map'))!.toString()).toBe('other org');
    await st.deletePrefix('org-without-artifacts');
  });

  it('rejects keys that could escape their namespace', async () => {
    const st = await d.make();
    for (const key of ['../x', 'a/../../b', '/abs', 'a//b', 'a/./b', '', 'a b'])
      await expect(st.put(key, Buffer.from('x')), key).rejects.toThrow('invalid artifact key');
  });
});
