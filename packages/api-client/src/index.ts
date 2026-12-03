/**
 * Typed client for the Moooni management API, generated from docs/openapi.json
 * (`pnpm openapi:generate`). Do not edit schema.d.ts by hand.
 */
import createFetchClient, { type Client, type Middleware } from 'openapi-fetch';
import type { paths, components } from './schema.d.ts';

export type { paths, components };
export type MoooniClient = Client<paths>;

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown; requestId: string };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly details: unknown;
  constructor(status: number, body: Partial<ApiErrorBody> | undefined) {
    super(body?.error?.message ?? `Request failed with status ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.error?.code ?? 'UNKNOWN';
    this.requestId = body?.error?.requestId;
    this.details = body?.error?.details;
  }
}

export interface ClientOptions {
  baseUrl?: string;
  /** Returns the CSRF token for cookie sessions (sent on mutating requests). */
  csrfToken?: () => string | null;
  /** Bearer token for ADMIN_API / READ_ONLY keys (server-to-server use). */
  apiKey?: string;
  fetch?: typeof fetch;
}

export function createClient(opts: ClientOptions = {}): MoooniClient {
  const client = createFetchClient<paths>({
    baseUrl: opts.baseUrl ?? '',
    credentials: 'same-origin',
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const auth: Middleware = {
    onRequest({ request }) {
      if (opts.apiKey) request.headers.set('authorization', `Bearer ${opts.apiKey}`);
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        const t = opts.csrfToken?.();
        if (t) request.headers.set('x-csrf-token', t);
      }
      return request;
    },
  };
  client.use(auth);
  return client;
}

/** Unwraps an openapi-fetch result, throwing ApiError on non-2xx. */
export async function unwrap<T>(p: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  const { data, error, response } = await p;
  if (!response.ok) throw new ApiError(response.status, error as Partial<ApiErrorBody>);
  return data as T;
}
