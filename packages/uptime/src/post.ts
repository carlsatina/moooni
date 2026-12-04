import http from 'node:http';
import https from 'node:https';
import type { SsrfGuard } from './ssrf.ts';

export interface PostResult {
  status: number;
  body: string;
}

/**
 * POSTs to a user-supplied URL through the SSRF guard (vetted, pinned address; no redirects followed; 64 KiB of the
 * response read). Used for notification webhooks.
 */
export async function guardedPost(guard: SsrfGuard, rawUrl: string, body: string, opts: { headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<PostResult> {
  const url = await guard.assertUrl(rawUrl);
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'POST',
        lookup: guard.lookup(),
        agent: false,
        signal,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'Moooni-Notifications/1.0', ...opts.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (d: Buffer) => {
          size += d.length;
          if (size <= 65_536) chunks.push(d);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
