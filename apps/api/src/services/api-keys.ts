import { randomToken, sha256Hex } from '@moooni/shared';
import type { ApiKeyType } from '@moooni/database';

const TYPE_PREFIX: Record<ApiKeyType, string> = {
  BROWSER_INGEST: 'mk_pub',
  SERVER_INGEST: 'mk_srv',
  AGENT: 'mk_agt',
  ADMIN_API: 'mk_adm',
  READ_ONLY: 'mk_ro',
};

export const INGEST_KEY_TYPES: ReadonlySet<ApiKeyType> = new Set([
  'BROWSER_INGEST',
  'SERVER_INGEST',
  'AGENT',
]);

/** New token: `<type prefix>_<40 base62 chars>`. Only the SHA-256 hash is stored. */
export function generateApiKey(type: ApiKeyType): { token: string; prefix: string; secretHash: string } {
  const token = `${TYPE_PREFIX[type]}_${randomToken(40)}`;
  return { token, prefix: token.slice(0, TYPE_PREFIX[type].length + 7), secretHash: sha256Hex(token) };
}
