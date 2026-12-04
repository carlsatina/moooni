import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, redactUrl } from '../src/logger.ts';

function capture() {
  const lines: string[] = [];
  const dest = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
  return { lines, log: createLogger('test', 'info', dest) };
}

describe('logger redaction', () => {
  it('removes credential query parameters from URLs', () => {
    expect(redactUrl('/api/v1/ingest/events?key=mb_abc123&v=1')).toBe('/api/v1/ingest/events?key=[redacted]&v=1');
    expect(redactUrl('/x?a=1&token=t&api_key=k#f')).toBe('/x?a=1&token=[redacted]&api_key=[redacted]#f');
    expect(redactUrl('/plain?monkey=1')).toBe('/plain?monkey=1');
  });

  it('never writes request headers, keys in URLs, passwords or tokens', async () => {
    const { lines, log } = capture();
    log.info({ req: { id: 'r1', method: 'POST', url: '/ingest?key=SECRETKEY', ip: '1.2.3.4', headers: { authorization: 'Bearer SECRETBEARER', cookie: 'moooni_session=SECRETCOOKIE', 'x-moooni-key': 'SECRETHDR' } } }, 'request');
    log.info({ password: 'SECRETPW', body: { token: 'SECRETTOKEN', secret: 'SECRETSECRET' }, headers: { authorization: 'Bearer SECRETH2' } }, 'other');
    await new Promise((r) => setImmediate(r));
    const out = lines.join('');
    expect(out).not.toMatch(/SECRET/);
    expect(out).toContain('"url":"/ingest?key=[redacted]"');
    expect(out).toContain('"remoteAddress":"1.2.3.4"');
  });
});
