import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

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
