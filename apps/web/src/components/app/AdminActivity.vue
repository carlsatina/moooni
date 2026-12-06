<script setup lang="ts">
/** Platform activity: audit entries not tied to an organization (branding, super administrators, account security). */
import { useInfiniteQuery } from '@tanstack/vue-query';
import { computed } from 'vue';
import { api, unwrap } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import { Button } from '@/components/ui/button';

const q = useInfiniteQuery({
  queryKey: ['admin-activity'],
  initialPageParam: '',
  queryFn: ({ pageParam }) => unwrap(api.GET('/api/v1/admin/audit-logs', { params: { query: { limit: 50, ...(pageParam ? { before: pageParam } : {}) } } })),
  getNextPageParam: (last) => (last.data.length === 50 ? last.data.at(-1)!.id : undefined),
});
const rows = computed(() => q.data.value?.pages.flatMap((p) => p.data) ?? []);
const LABEL: Record<string, string> = {
  'platform.super_admin_granted': 'Made super administrator',
  'platform.super_admin_revoked': 'Removed super administrator',
  'platform.branding_updated': 'Changed branding',
  'platform.branding_asset_updated': 'Uploaded a branding image',
  'platform.branding_asset_removed': 'Removed a branding image',
  'platform.billing_report_resent': 'Resent a usage report',
  'organization.created': 'Created an organization',
  'organization.deleted': 'Deleted an organization',
  'user.mfa_enabled': 'Turned on two-factor authentication',
  'user.mfa_disabled': 'Turned off two-factor authentication',
  'user.password_reset': 'Reset a password',
  'user.sso_linked': 'Linked single sign-on',
  'user.sso_created': 'Signed up with single sign-on',
  'user.mfa_reset': 'Reset two-factor authentication',
  'user.mfa_recovery_code_used': 'Used a recovery code',
  'user.mfa_recovery_codes_replaced': 'Replaced recovery codes',
  'user.password_changed': 'Changed their password',
  'organization.updated': 'Changed an organization',
  'organization.limits_updated': 'Changed organization limits',
  'organization.retention_updated': 'Changed organization retention',
};
const subject = (r: (typeof rows.value)[number]) => {
  const m = (r.metadata ?? {}) as Record<string, unknown>;
  return typeof m.email === 'string' ? m.email : typeof m.name === 'string' ? m.name : typeof m.kind === 'string' ? m.kind : '';
};
</script>

<template>
  <section class="mt-6 rounded-xl border bg-card" aria-labelledby="activity-title">
    <div class="border-b px-4 py-2">
      <h2 id="activity-title" class="text-sm font-semibold">Platform activity</h2>
      <p class="text-xs text-muted-foreground">Changes outside any organization. Each organization's own changes are in its audit log.</p>
    </div>
    <ErrorState v-if="q.error.value" :error="q.error.value" class="m-4" />
    <ul v-else class="divide-y text-sm">
      <li v-for="r in rows" :key="r.id" class="flex flex-wrap items-baseline gap-x-3 px-4 py-2" data-testid="platform-activity">
        <span class="w-40 shrink-0 text-xs text-muted-foreground tabular-nums">{{ formatDateTime(r.ts) }}</span>
        <span class="font-medium">{{ r.actor?.name ?? 'System' }}</span>
        <span>{{ LABEL[r.action] ?? r.action }}</span>
        <span v-if="subject(r)" class="font-mono text-xs text-muted-foreground">{{ subject(r) }}</span>
      </li>
      <li v-if="q.data.value && !rows.length" class="px-4 py-8 text-center text-muted-foreground">Nothing yet.</li>
    </ul>
    <div v-if="q.hasNextPage.value" class="border-t p-2 text-center">
      <Button size="sm" variant="ghost" :disabled="q.isFetchingNextPage.value" @click="q.fetchNextPage()">Older</Button>
    </div>
  </section>
</template>
