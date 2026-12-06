<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMutation, useQuery } from '@tanstack/vue-query';
import { useRouter } from 'vue-router';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import CreateKeyDialog from '@/components/app/CreateKeyDialog.vue';
import ApiKeyTable from '@/components/app/ApiKeyTable.vue';
import UsagePanel from '@/components/app/UsagePanel.vue';
import MfaPanel from '@/components/app/MfaPanel.vue';
import RetentionEditor from '@/components/app/RetentionEditor.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';

const auth = useAuth();
const router = useRouter();
const org = computed(() => auth.currentOrg!);

const current = ref('');
const next = ref('');
const done = ref(false);
const changePw = useMutation({
  mutationFn: () => unwrap(api.POST('/api/v1/auth/change-password', { body: { currentPassword: current.value, newPassword: next.value } })),
  onSuccess: () => {
    current.value = next.value = '';
    done.value = true;
  },
});

const orgName = ref('');
const renameOrg = useMutation({
  mutationFn: () => unwrap(api.PATCH('/api/v1/organizations/{orgId}', { params: { path: { orgId: org.value.id } }, body: { name: orgName.value } })),
  onSuccess: () => auth.refresh(),
});
const sessionsSetting = useMutation({
  mutationFn: (on: boolean) => unwrap(api.PATCH('/api/v1/organizations/{orgId}', { params: { path: { orgId: org.value.id } }, body: { analyticsSessions: on } })),
  onSuccess: () => auth.refresh(),
});
const deleteOrg = async () => {
  await unwrap(api.DELETE('/api/v1/organizations/{orgId}', { params: { path: { orgId: org.value.id } } }));
  await auth.refresh();
  router.push('/');
};

const mgmtKeys = useQuery({
  queryKey: ['api-keys', org.value.id, 'management'],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/api-keys', { params: { path: { orgId: org.value.id } } })),
  select: (d) => d.data.filter((k) => k.type === 'ADMIN_API' || k.type === 'READ_ONLY'),
  enabled: auth.can('apikey:read'),
});
</script>

<template>
  <PageHeader title="Settings" />
  <div class="grid gap-6 lg:grid-cols-2">
    <section class="rounded-xl border bg-card p-5">
      <h2 class="font-semibold">Your account</h2>
      <p class="mt-1 text-sm text-muted-foreground">{{ auth.me?.user.email }}</p>
      <p v-if="auth.me && !auth.me.user.hasPassword" class="mt-4 text-sm text-muted-foreground">You sign in with single sign-on; this account has no password.</p>
      <form v-else class="mt-4 space-y-3" @submit.prevent="changePw.mutate()">
        <div class="space-y-1.5"><Label for="cur">Current password</Label><Input id="cur" v-model="current" type="password" autocomplete="current-password" required /></div>
        <div class="space-y-1.5"><Label for="new">New password</Label><Input id="new" v-model="next" type="password" autocomplete="new-password" minlength="12" required /></div>
        <ErrorState v-if="changePw.error.value" :error="changePw.error.value" />
        <p v-if="done" class="text-sm text-success">Password changed. Other sessions were signed out.</p>
        <Button type="submit" :disabled="changePw.isPending.value">Change password</Button>
      </form>
    </section>

    <MfaPanel />

    <section v-if="auth.can('org:update')" class="rounded-xl border bg-card p-5">
      <h2 class="font-semibold">Organization</h2>
      <form class="mt-4 space-y-3" @submit.prevent="renameOrg.mutate()">
        <div class="space-y-1.5"><Label for="oname">Name</Label><Input id="oname" v-model="orgName" :placeholder="org.name" required maxlength="100" /></div>
        <ErrorState v-if="renameOrg.error.value" :error="renameOrg.error.value" />
        <Button type="submit" :disabled="renameOrg.isPending.value">Rename</Button>
      </form>
      <div class="mt-6 border-t pt-4">
        <div class="flex items-start gap-3">
          <Checkbox
            id="analytics-sessions"
            :model-value="org.analyticsSessions"
            :disabled="sessionsSetting.isPending.value"
            @update:model-value="(v) => sessionsSetting.mutate(v === true)"
          />
          <div>
            <Label for="analytics-sessions">Show individual sessions in Analytics</Label>
            <p class="mt-1 text-sm text-muted-foreground">
              Lists single visits (pages, events and errors of one browser tab) under Analytics → Sessions. They are anonymous: no IP
              addresses, cookies or user ids, and visits are never linked to each other. Off: Analytics shows totals only.
            </p>
            <ErrorState v-if="sessionsSetting.error.value" :error="sessionsSetting.error.value" class="mt-2" />
          </div>
        </div>
      </div>
      <div v-if="auth.can('org:delete')" class="mt-6 border-t pt-4">
        <div class="text-sm font-medium">Delete organization</div>
        <p class="mt-1 text-sm text-muted-foreground">Deletes all projects, keys, members and stored telemetry.</p>
        <ConfirmDialog :title="`Delete ${org.name}?`" description="Everything in this organization is permanently deleted." confirm-label="Delete organization" :action="deleteOrg">
          <Button variant="destructive" class="mt-3">Delete organization</Button>
        </ConfirmDialog>
      </div>
    </section>

    <UsagePanel :org-id="org.id" />
    <RetentionEditor scope="organization" :id="org.id" :editable="auth.can('org:update')" />
    <section v-if="auth.can('apikey:read')" class="rounded-xl border bg-card p-5 lg:col-span-2">
      <div class="mb-3 flex items-center justify-between">
        <div>
          <h2 class="font-semibold">Management API keys</h2>
          <p class="mt-1 text-sm text-muted-foreground">For scripts and integrations calling the REST API (<a href="/api/docs" class="underline">API docs</a>).</p>
        </div>
        <CreateKeyDialog v-if="auth.can('apikey:manage')" :org-id="org.id" :types="['READ_ONLY', 'ADMIN_API']" />
      </div>
      <ErrorState v-if="mgmtKeys.error.value" :error="mgmtKeys.error.value" />
      <ApiKeyTable v-else :keys="mgmtKeys.data.value ?? []" :can-manage="auth.can('apikey:manage')" />
    </section>
  </div>
</template>
