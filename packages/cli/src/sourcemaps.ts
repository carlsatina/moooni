import { readdir, readFile, unlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

export interface FoundMap {
  path: string;
  /** Artifact name: URL of the minified file the map belongs to. */
  name: string;
}

/** Every `*.map` under `dir`, named `<urlPrefix>/<path of the minified file>` (e.g. `~/assets/app-3f9a.js`). */
export async function findSourceMaps(dir: string, urlPrefix: string): Promise<FoundMap[]> {
  const prefix = urlPrefix.replace(/\/+$/, '');
  const out: FoundMap[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') await walk(p);
      } else if (e.isFile() && e.name.endsWith('.map')) {
        const rel = relative(dir, p).split(sep).join('/').replace(/\.map$/, '');
        out.push({ path: p, name: `${prefix}/${rel}` });
      }
    }
  }
  await walk(dir);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export interface UploadOptions {
  endpoint: string;
  apiKey: string;
  projectId: string;
  release: string;
  maps: FoundMap[];
  concurrency?: number;
  deleteAfter?: boolean;
  log?: (line: string) => void;
  fetch?: typeof fetch;
}

export interface UploadResult {
  uploaded: number;
  failed: { name: string; error: string }[];
}

export async function uploadSourceMaps(o: UploadOptions): Promise<UploadResult> {
  const base = o.endpoint.replace(/\/+$/, '');
  const doFetch = o.fetch ?? fetch;
  const log = o.log ?? (() => {});
  const queue = [...o.maps];
  const result: UploadResult = { uploaded: 0, failed: [] };
  const worker = async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      const url = `${base}/api/v1/projects/${encodeURIComponent(o.projectId)}/source-maps?${new URLSearchParams({ release: o.release, name: m.name })}`;
      try {
        const body = await readFile(m.path);
        let res: Response | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          res = await doFetch(url, { method: 'POST', headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/octet-stream' }, body });
          if (res.status < 500 && res.status !== 429) break;
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        }
        if (!res!.ok) {
          const detail = (await res!.json().catch(() => null)) as { error?: { message?: string } } | null;
          throw new Error(`${res!.status} ${detail?.error?.message ?? res!.statusText}`);
        }
        result.uploaded++;
        log(`uploaded ${m.name} (${(body.length / 1024).toFixed(1)} KiB)`);
        if (o.deleteAfter) await unlink(m.path);
      } catch (err) {
        result.failed.push({ name: m.name, error: (err as Error).message });
        log(`FAILED   ${m.name}: ${(err as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency ?? 4) }, worker));
  return result;
}
