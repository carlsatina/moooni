import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger };

/** Query parameters that can carry credentials (browser beacons send their ingestion key as `?key=`). */
const SECRET_PARAMS = /([?&](?:key|api_key|apikey|token|access_token|secret|password)=)[^&#]*/gi;

/** A URL with the values of credential-carrying query parameters replaced. */
export function redactUrl(url: string): string {
  return url.replace(SECRET_PARAMS, '$1[redacted]');
}

/** Request serializer: method, URL (credentials removed), remote address and request id; never headers or bodies. */
function req(r: { id?: unknown; method?: string; url?: string; ip?: string; socket?: { remoteAddress?: string } }) {
  return { id: r.id, method: r.method, url: r.url ? redactUrl(r.url) : r.url, remoteAddress: r.ip ?? r.socket?.remoteAddress };
}

/**
 * Structured JSON logger. Never log secrets: requests are logged without headers and with credential query parameters
 * removed, and common credential paths are redacted wherever they appear in a log object.
 */
export function createLogger(name: string, level = process.env.LOG_LEVEL ?? 'info', destination?: DestinationStream): Logger {
  return pino(
    {
      name,
      level,
      serializers: { req },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["x-moooni-key"]',
          'headers.authorization',
          'headers.cookie',
          'headers["x-moooni-key"]',
          'password',
          '*.password',
          'token',
          '*.token',
          'secret',
          '*.secret',
        ],
        censor: '[redacted]',
      },
    },
    destination,
  );
}
