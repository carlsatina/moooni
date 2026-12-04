import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** Binary artifacts (source maps): keys are server-generated paths such as `<org>/<project>/sourcemaps/<id>.map`. */
export interface ArtifactStore {
  put(key: string, data: Buffer): Promise<void>;
  /** null when missing. */
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  /** Deletes every artifact under `prefix/` (project or organization deletion). */
  deletePrefix(prefix: string): Promise<void>;
}

const KEY = /^[A-Za-z0-9_-][A-Za-z0-9_./-]*$/;

/** Local filesystem store (single node, or a shared volume). Writes are atomic (temp file + rename). */
export class FsArtifactStore implements ArtifactStore {
  readonly #root: string;
  constructor(dir: string) {
    this.#root = resolve(dir);
  }

  #path(key: string): string {
    if (!KEY.test(key) || key.split('/').some((p) => p === '..' || p === '.' || p === ''))
      throw new Error(`invalid artifact key: ${key}`);
    return join(this.#root, key);
  }

  async put(key: string, data: Buffer): Promise<void> {
    const path = this.#path(key);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, path);
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.#path(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.#path(key), { force: true });
  }

  async deletePrefix(prefix: string): Promise<void> {
    await rm(this.#path(prefix), { recursive: true, force: true });
  }
}

export interface S3ArtifactOptions {
  bucket: string;
  region: string;
  /** For S3-compatible services (MinIO, Ceph, R2 …); omit for AWS. */
  endpoint?: string;
  /** Path-style URLs (`endpoint/bucket/key`), needed by most S3-compatible services. */
  forcePathStyle?: boolean;
  /** Static credentials; omit to use the AWS default chain (environment, instance or task role). */
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Key prefix inside the bucket, e.g. `moooni/` (several installations sharing one bucket). */
  prefix?: string;
}

/**
 * S3 (or S3-compatible) store, for deployments where the API and the workers do not share a disk (ADR 0024). Objects
 * are written whole (S3 PUT is atomic); keys are validated exactly as in the filesystem store.
 */
export class S3ArtifactStore implements ArtifactStore {
  readonly #s3: S3Client;
  readonly #bucket: string;
  readonly #prefix: string;

  constructor(o: S3ArtifactOptions) {
    this.#s3 = new S3Client({
      region: o.region,
      endpoint: o.endpoint,
      forcePathStyle: o.forcePathStyle ?? !!o.endpoint,
      credentials: o.accessKeyId && o.secretAccessKey ? { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey } : undefined,
    });
    this.#bucket = o.bucket;
    this.#prefix = o.prefix ? o.prefix.replace(/\/?$/, '/') : '';
  }

  #key(key: string): string {
    if (!KEY.test(key) || key.split('/').some((p) => p === '..' || p === '.' || p === ''))
      throw new Error(`invalid artifact key: ${key}`);
    return this.#prefix + key;
  }

  async put(key: string, data: Buffer): Promise<void> {
    await this.#s3.send(new PutObjectCommand({ Bucket: this.#bucket, Key: this.#key(key), Body: data, ContentType: 'application/octet-stream' }));
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      const r = await this.#s3.send(new GetObjectCommand({ Bucket: this.#bucket, Key: this.#key(key) }));
      return r.Body ? Buffer.from(await r.Body.transformToByteArray()) : null;
    } catch (err) {
      if (err instanceof NoSuchKey || (err as { name?: string }).name === 'NotFound') return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await this.#s3.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: this.#key(key) }));
  }

  async deletePrefix(prefix: string): Promise<void> {
    const p = `${this.#key(prefix)}/`;
    let token: string | undefined;
    do {
      const page = await this.#s3.send(new ListObjectsV2Command({ Bucket: this.#bucket, Prefix: p, ContinuationToken: token }));
      const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
      if (keys.length) {
        const r = await this.#s3.send(new DeleteObjectsCommand({ Bucket: this.#bucket, Delete: { Objects: keys, Quiet: true } }));
        if (r.Errors?.length) throw new Error(`could not delete ${r.Errors.length} artifacts under ${prefix}: ${r.Errors[0]?.Message ?? ''}`);
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
}

/** The configured store: `ARTIFACTS_DRIVER=s3` uses S3, anything else the filesystem directory. */
export function createArtifactStore(c: { driver: 'fs' | 's3'; dir: string; s3?: S3ArtifactOptions }): ArtifactStore {
  if (c.driver === 's3') {
    if (!c.s3?.bucket) throw new Error('ARTIFACTS_DRIVER=s3 needs ARTIFACTS_S3_BUCKET');
    return new S3ArtifactStore(c.s3);
  }
  return new FsArtifactStore(c.dir);
}
