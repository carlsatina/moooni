import { AppError } from './errors.ts';

/** Opaque keyset cursor. Encodes the sort key of the last row returned. */
export function encodeCursor(parts: (string | number)[]): string {
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

export function decodeCursor(cursor: string, arity: number): (string | number)[] {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(v) &&
      v.length === arity &&
      v.every((x) => typeof x === 'string' || typeof x === 'number')
    )
      return v as (string | number)[];
  } catch {
    /* fallthrough */
  }
  throw new AppError('BAD_REQUEST', 'Invalid cursor');
}
