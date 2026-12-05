import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api, setCsrfToken, unwrap, queryClient, type Me, type OrgRole } from '@/lib/api';

const ORG_KEY = 'moooni-org';

/** Mirrors shared/rbac.ts so the UI hides actions the server would refuse. */
const PERMS: Record<OrgRole, string[]> = {
  VIEWER: ['org:read', 'member:read', 'project:read', 'telemetry:read'],
  OPERATOR: ['org:read', 'member:read', 'project:read', 'telemetry:read', 'incident:manage', 'issue:manage'],
  DEVELOPER: ['org:read', 'member:read', 'project:read', 'telemetry:read', 'incident:manage', 'issue:manage', 'apikey:read', 'alert:manage', 'release:manage'],
  ADMIN: ['org:read', 'member:read', 'project:read', 'telemetry:read', 'incident:manage', 'issue:manage', 'apikey:read', 'alert:manage', 'release:manage', 'org:update', 'member:manage', 'project:manage', 'apikey:manage', 'audit:read'],
  ORGANIZATION_OWNER: ['org:read', 'member:read', 'project:read', 'telemetry:read', 'incident:manage', 'issue:manage', 'apikey:read', 'alert:manage', 'release:manage', 'org:update', 'member:manage', 'project:manage', 'apikey:manage', 'audit:read', 'org:delete'],
};

export const useAuth = defineStore('auth', () => {
  const me = ref<Me | null>(null);
  const loaded = ref(false);
  const needsSetup = ref(false);
  const currentOrgId = ref<string | null>(localStorage.getItem(ORG_KEY));

  const currentOrg = computed(() => me.value?.organizations.find((o) => o.id === currentOrgId.value) ?? me.value?.organizations[0] ?? null);
  const role = computed<OrgRole | null>(() => (currentOrg.value?.role as OrgRole | undefined) ?? null);
  const can = (perm: string) => !!role.value && PERMS[role.value].includes(perm);

  function apply(m: Me | null) {
    me.value = m;
    setCsrfToken(m?.csrfToken ?? null);
    if (m && !m.organizations.some((o) => o.id === currentOrgId.value)) selectOrg(m.organizations[0]?.id ?? null);
  }

  function selectOrg(id: string | null) {
    currentOrgId.value = id;
    if (id) localStorage.setItem(ORG_KEY, id);
    else localStorage.removeItem(ORG_KEY);
  }

  async function load(force = false) {
    if (loaded.value && !force) return;
    const status = await unwrap(api.GET('/api/v1/auth/setup-status'));
    needsSetup.value = status.needsSetup;
    if (!status.needsSetup) {
      const { data, response } = await api.GET('/api/v1/auth/me');
      apply(response.ok && data ? data : null);
    }
    loaded.value = true;
  }

  /** Password sign-in; returns the second-step token when two-factor sign-in is enabled (then call `verifyMfa`). */
  async function login(email: string, password: string): Promise<{ mfaToken: string } | null> {
    const r = await unwrap(api.POST('/api/v1/auth/login', { body: { email, password } }));
    if ('mfaRequired' in r) return { mfaToken: r.mfaToken };
    apply(r);
    return null;
  }
  async function verifyMfa(mfaToken: string, code: string) {
    apply(await unwrap(api.POST('/api/v1/auth/mfa/verify', { body: { mfaToken, code } })));
  }

  async function setup(body: { name: string; email: string; password: string; organizationName: string }) {
    apply(await unwrap(api.POST('/api/v1/auth/setup', { body })));
    needsSetup.value = false;
  }

  /** Accepts an invitation (ADR 0037). New password accounts come back signed in; returns whether to sign in. */
  async function acceptInvitation(token: string, body: { name?: string; password?: string }): Promise<boolean> {
    const r = await unwrap(api.POST('/api/v1/auth/invitations/{token}/accept', { params: { path: { token } }, body }));
    if (r.me) apply(r.me);
    else if (!r.needsSignIn) await load(true);
    if (!r.needsSignIn) selectOrg(r.organizationId);
    return r.needsSignIn;
  }

  async function logout() {
    await api.POST('/api/v1/auth/logout').catch(() => {});
    apply(null);
    queryClient.clear();
  }

  return { me, loaded, needsSetup, currentOrgId, currentOrg, role, can, load, login, verifyMfa, setup, acceptInvitation, logout, selectOrg, refresh: () => load(true) };
});
