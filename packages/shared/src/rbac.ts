/** Single permission matrix for the whole platform. Keep in sync with docs/security.md. */
export const ORG_ROLES = ['ORGANIZATION_OWNER', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export const PERMISSIONS = [
  'org:read',
  'org:update',
  'org:delete',
  'member:read',
  'member:manage',
  'project:read',
  'project:manage',
  'apikey:read',
  'apikey:manage',
  'telemetry:read',
  'audit:read',
  'incident:manage',
  'issue:manage',
  'release:manage',
  'alert:manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const VIEWER: Permission[] = ['org:read', 'member:read', 'project:read', 'telemetry:read'];
const OPERATOR: Permission[] = [...VIEWER, 'incident:manage', 'issue:manage'];
const DEVELOPER: Permission[] = [...OPERATOR, 'apikey:read', 'alert:manage', 'release:manage'];
const ADMIN: Permission[] = [
  ...DEVELOPER,
  'org:update',
  'member:manage',
  'project:manage',
  'apikey:manage',
  'audit:read',
];
const OWNER: Permission[] = [...ADMIN, 'org:delete'];

export const ROLE_PERMISSIONS: Record<OrgRole, ReadonlySet<Permission>> = {
  ORGANIZATION_OWNER: new Set(OWNER),
  ADMIN: new Set(ADMIN),
  DEVELOPER: new Set(DEVELOPER),
  OPERATOR: new Set(OPERATOR),
  VIEWER: new Set(VIEWER),
};

export const roleHas = (role: OrgRole, perm: Permission): boolean => ROLE_PERMISSIONS[role].has(perm);

/** Rank used to stop users granting roles above their own. */
export const ROLE_RANK: Record<OrgRole, number> = {
  ORGANIZATION_OWNER: 5,
  ADMIN: 4,
  DEVELOPER: 3,
  OPERATOR: 2,
  VIEWER: 1,
};
