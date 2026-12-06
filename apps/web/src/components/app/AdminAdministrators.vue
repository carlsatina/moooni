<script setup lang="ts">
/** Accounts of the installation and who is a super administrator (there is always at least one). */
import { ref } from 'vue';
import { refDebounced } from '@vueuse/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { Search, ShieldCheck } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { timeAgo } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const auth = useAuth();
const qc = useQueryClient();
const search = ref('');
const term = refDebounced(search, 250);
const users = useQuery({
  queryKey: ['admin-users', term],
  queryFn: () => unwrap(api.GET('/api/v1/admin/users', { params: { query: { ...(term.value.trim() ? { q: term.value.trim() } : {}), limit: 100 } } })),
});
type User = NonNullable<typeof users.data.value>['data'][number];

const target = ref<User | null>(null);
const change = useMutation({
  mutationFn: () =>
    unwrap(api.PATCH('/api/v1/admin/users/{userId}', { params: { path: { userId: target.value!.id } }, body: { isSuperAdmin: !target.value!.isSuperAdmin } })),
  onSuccess: async (d) => {
    const self = d.data.id === auth.me?.user.id;
    target.value = null;
    qc.invalidateQueries({ queryKey: ['admin-users'] });
    qc.invalidateQueries({ queryKey: ['admin-activity'] });
    // Removing your own role: the platform pages are no longer yours.
    if (self && !d.data.isSuperAdmin) await auth.load(true);
  },
});
const resetting = ref<User | null>(null);
const resetMfa = useMutation({
  mutationFn: () => unwrap(api.DELETE('/api/v1/admin/users/{userId}/mfa', { params: { path: { userId: resetting.value!.id } } })),
  onSuccess: () => {
    resetting.value = null;
    qc.invalidateQueries({ queryKey: ['admin-users'] });
    qc.invalidateQueries({ queryKey: ['admin-activity'] });
  },
});
const openReset = (u: User) => {
  resetMfa.reset();
  resetting.value = u;
};
const open = (u: User) => {
  change.reset();
  target.value = u;
};
</script>

<template>
  <section class="rounded-xl border bg-card" aria-labelledby="admins-title">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
      <div>
        <h2 id="admins-title" class="text-sm font-semibold">Accounts</h2>
        <p class="text-xs text-muted-foreground">Super administrators manage the whole installation: organizations, limits, branding and these roles.</p>
      </div>
      <div class="relative w-64">
        <Search class="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input v-model="search" class="h-8 pl-8" placeholder="Search name or e-mail" aria-label="Search accounts" />
      </div>
    </div>
    <ErrorState v-if="users.error.value" :error="users.error.value" class="m-4" />
    <Table v-else>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Sign-in</TableHead>
          <TableHead class="text-right">Organizations</TableHead>
          <TableHead>Last sign-in</TableHead>
          <TableHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow v-for="u in users.data.value?.data ?? []" :key="u.id" data-testid="admin-user">
          <TableCell>
            <div class="flex items-center gap-2 font-medium">
              {{ u.name }}
              <Badge v-if="u.isSuperAdmin" class="gap-1"><ShieldCheck class="size-3" /> Super administrator</Badge>
              <Badge v-if="u.disabled" variant="secondary">disabled</Badge>
              <span v-if="u.id === auth.me?.user.id" class="text-xs text-muted-foreground">(you)</span>
            </div>
            <div class="text-xs text-muted-foreground">{{ u.email }}</div>
          </TableCell>
          <TableCell class="text-sm text-muted-foreground">
            {{ [u.hasPassword ? 'password' : null, u.sso ? 'SSO' : null].filter(Boolean).join(' + ') || '—' }}<span v-if="u.mfaEnabled"> · MFA</span>
            <span v-else-if="u.isSuperAdmin && u.hasPassword" class="text-amber-700 dark:text-amber-400"> · no MFA</span>
          </TableCell>
          <TableCell class="text-right tabular-nums">{{ u.organizations }}</TableCell>
          <TableCell class="text-sm text-muted-foreground">{{ u.lastLoginAt ? timeAgo(u.lastLoginAt) : 'never' }}</TableCell>
          <TableCell class="text-right whitespace-nowrap">
            <Button v-if="u.mfaEnabled && u.id !== auth.me?.user.id" size="sm" variant="ghost" @click="openReset(u)">Reset two-factor</Button>
            <Button v-if="u.isSuperAdmin" size="sm" variant="ghost" class="text-destructive" @click="open(u)">Remove super administrator</Button>
            <Button v-else-if="!u.disabled" size="sm" variant="outline" @click="open(u)">Make super administrator</Button>
          </TableCell>
        </TableRow>
        <TableRow v-if="users.data.value && !users.data.value.data.length">
          <TableCell colspan="5" class="py-8 text-center text-sm text-muted-foreground">No account matches.</TableCell>
        </TableRow>
      </TableBody>
    </Table>
    <p v-if="users.data.value && users.data.value.total > users.data.value.data.length" class="border-t px-4 py-2 text-xs text-muted-foreground">
      Showing {{ users.data.value.data.length }} of {{ users.data.value.total }}: search to find others.
    </p>
  </section>

  <Dialog :open="target !== null" @update:open="(v) => !v && (target = null)">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{{ target?.isSuperAdmin ? 'Remove super administrator?' : 'Make super administrator?' }}</DialogTitle>
        <DialogDescription v-if="target && !target.isSuperAdmin">
          {{ target.name }} ({{ target.email }}) will be able to see and manage every organization, change limits, branding and
          these roles. It takes effect on their next request.
          <template v-if="target.hasPassword && !target.mfaEnabled"> They have no two-factor authentication yet: ask them to turn it on.</template>
        </DialogDescription>
        <DialogDescription v-else-if="target">
          {{ target.id === auth.me?.user.id ? 'You' : `${target.name} (${target.email})` }} will keep their organization roles but lose access to the platform pages.
        </DialogDescription>
      </DialogHeader>
      <ErrorState v-if="change.error.value" :error="change.error.value" />
      <DialogFooter>
        <Button variant="outline" @click="target = null">Cancel</Button>
        <Button :variant="target?.isSuperAdmin ? 'destructive' : 'default'" :disabled="change.isPending.value" @click="change.mutate()">
          {{ target?.isSuperAdmin ? 'Remove' : 'Make super administrator' }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog :open="resetting !== null" @update:open="(v) => !v && (resetting = null)">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Reset two-factor sign-in?</DialogTitle>
        <DialogDescription v-if="resetting">
          For someone who lost both their authenticator and their recovery codes. {{ resetting.name }} ({{ resetting.email }}) then
          signs in with their password alone and should set it up again. Confirm who is asking before you do this.
        </DialogDescription>
      </DialogHeader>
      <ErrorState v-if="resetMfa.error.value" :error="resetMfa.error.value" />
      <DialogFooter>
        <Button variant="outline" @click="resetting = null">Cancel</Button>
        <Button variant="destructive" :disabled="resetMfa.isPending.value" @click="resetMfa.mutate()">Reset two-factor</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
