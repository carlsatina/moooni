import { Type } from '@fastify/type-provider-typebox';

export const Uuid = Type.String({ format: 'uuid' });
export const IdParams = <K extends string>(name: K) =>
  Type.Object({ [name]: Uuid } as { [P in K]: typeof Uuid });
export const DateTime = Type.String({ format: 'date-time' });
export const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(t: T) =>
  Type.Union([t, Type.Null()]);

export const OrgRoleSchema = Type.Enum(['ORGANIZATION_OWNER', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER']);
export const ApplicationTypeSchema = Type.Enum(['WEBSITE', 'FRONTEND', 'BACKEND', 'SERVICE', 'MOBILE']);
export const ApiKeyTypeSchema = Type.Enum([
  'BROWSER_INGEST',
  'SERVER_INGEST',
  'AGENT',
  'ADMIN_API',
  'READ_ONLY',
]);

export const ErrorResponse = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    details: Type.Optional(Type.Unknown()),
    requestId: Type.String(),
  }),
});

export const Organization = Type.Object({
  id: Uuid,
  name: Type.String(),
  slug: Type.String(),
  createdAt: DateTime,
  role: Type.Optional(OrgRoleSchema),
  /** Analytics → Sessions may list individual visits (ADR 0042). */
  analyticsSessions: Type.Boolean(),
});

export const Project = Type.Object({
  id: Uuid,
  organizationId: Uuid,
  name: Type.String(),
  slug: Type.String(),
  description: Nullable(Type.String()),
  createdAt: DateTime,
});

export const Application = Type.Object({
  id: Uuid,
  organizationId: Uuid,
  projectId: Uuid,
  name: Type.String(),
  slug: Type.String(),
  type: ApplicationTypeSchema,
  url: Nullable(Type.String()),
  excludedIps: Type.Array(Type.String()),
  createdAt: DateTime,
});

/** An IPv4/IPv6 address or CIDR range. */
export const IpRule = Type.String({ maxLength: 64, pattern: '^[0-9a-fA-F:.]+(/[0-9]{1,3})?$' });

export const ApiKey = Type.Object({
  id: Uuid,
  organizationId: Uuid,
  projectId: Nullable(Uuid),
  applicationId: Nullable(Uuid),
  type: ApiKeyTypeSchema,
  name: Type.String(),
  prefix: Type.String(),
  allowedOrigins: Type.Array(Type.String()),
  rateLimitPerSec: Type.Integer(),
  createdAt: DateTime,
  lastUsedAt: Nullable(DateTime),
  expiresAt: Nullable(DateTime),
  revokedAt: Nullable(DateTime),
});

export const Member = Type.Object({
  userId: Uuid,
  email: Type.String(),
  name: Type.String(),
  role: OrgRoleSchema,
  /** Projects the member is limited to; null = every project (ADR 0030). */
  projectIds: Nullable(Type.Array(Uuid)),
  createdAt: DateTime,
});

export const Me = Type.Object({
  user: Type.Object({ id: Uuid, email: Type.String(), name: Type.String(), isSuperAdmin: Type.Boolean(), hasPassword: Type.Boolean(), mfaEnabled: Type.Boolean() }),
  csrfToken: Type.String(),
  organizations: Type.Array(Organization),
});

/** Wrap a list in the standard `{ data, nextCursor }` envelope. */
export const ListOf = <T extends Parameters<typeof Type.Array>[0]>(t: T) =>
  Type.Object({ data: Type.Array(t), nextCursor: Nullable(Type.String()) });
export const DataOf = <T extends Parameters<typeof Type.Array>[0]>(t: T) => Type.Object({ data: t });

export const errorResponses = {
  400: ErrorResponse,
  401: ErrorResponse,
  403: ErrorResponse,
  404: ErrorResponse,
};

/** Prisma rows have Date fields; the serializer expects ISO strings. */
export function iso<T extends Record<string, unknown>>(
  row: T,
): { [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K] } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? v.toISOString() : v;
  return out as never;
}
