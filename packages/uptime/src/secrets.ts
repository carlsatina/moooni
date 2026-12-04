/**
 * Request headers and bodies of HTTP monitors can hold credentials (Authorization, API tokens). They are stored
 * encrypted apart from the rest of the check (`uptime_monitors.secrets_enc`) and are write-only through the API:
 * responses show header names with HIDDEN values.
 */
export const HIDDEN = '[hidden]';

export interface MonitorSecrets {
  headers?: Record<string, string>;
  body?: string;
}

type Config = Record<string, unknown>;

/** Moves `headers` and `body` out of a check config. */
export function splitSecrets(config: Config): { config: Config; secrets: MonitorSecrets } {
  const { headers, body, ...rest } = config;
  const secrets: MonitorSecrets = {};
  if (headers && typeof headers === 'object' && Object.keys(headers).length) secrets.headers = headers as Record<string, string>;
  if (typeof body === 'string' && body !== '') secrets.body = body;
  return { config: rest, secrets };
}

export const hasSecrets = (s: MonitorSecrets): boolean => !!(s.headers && Object.keys(s.headers).length) || !!s.body;

/**
 * Secrets after an update. A field left out keeps the stored value; a header sent back as HIDDEN keeps its stored
 * value; `headers: {}` or `body: ""` removes them.
 */
export function updateSecrets(incoming: Config, stored: MonitorSecrets): MonitorSecrets {
  const out: MonitorSecrets = {};
  if (!('headers' in incoming)) {
    if (stored.headers) out.headers = stored.headers;
  } else {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries((incoming.headers ?? {}) as Record<string, string>)) {
      const kept = value === HIDDEN ? Object.entries(stored.headers ?? {}).find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1] : value;
      if (kept !== undefined) headers[name] = kept;
    }
    if (Object.keys(headers).length) out.headers = headers;
  }
  if (!('body' in incoming)) {
    if (stored.body) out.body = stored.body;
  } else if (incoming.body === HIDDEN) {
    if (stored.body) out.body = stored.body;
  } else if (typeof incoming.body === 'string' && incoming.body !== '') out.body = incoming.body;
  return out;
}

/** What the API shows: header names with hidden values, and whether a body is set. */
export function maskSecrets(config: Config, secrets: MonitorSecrets): Config {
  const { config: rest, secrets: legacy } = splitSecrets(config); // rows written before encryption
  const all = { ...legacy, ...secrets };
  const out: Config = { ...rest };
  if (all.headers) out.headers = Object.fromEntries(Object.keys(all.headers).map((n) => [n, HIDDEN]));
  if (all.body) out.body = HIDDEN;
  return out;
}
