<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { formatNumber, timeAgo } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import CreateOrgDialog from '@/components/app/CreateOrgDialog.vue';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/** Every organization with usage and limits; super administrators set quotas and suspend ingestion (ADR 0026). */
const qc = useQueryClient();
const q = useQuery({ queryKey: ['admin-orgs'], queryFn: () => unwrap(api.GET('/api/v1/admin/organizations')), refetchInterval: 60_000 });
type Org = NonNullable<typeof q.data.value>['data'][number];

const editing = ref<Org | null>(null);
const form = reactive({ quota: '', suspended: false, reason: '' });
function edit(o: Org) {
  editing.value = o;
  Object.assign(form, { quota: o.monthlyEventQuota === null ? '' : String(o.monthlyEventQuota), suspended: o.suspendedAt !== null, reason: o.suspendedReason ?? '' });
}
const save = useMutation({
  mutationFn: () =>
    unwrap(
      api.PATCH('/api/v1/admin/organizations/{orgId}', {
        params: { path: { orgId: editing.value!.id } },
        body: {
          monthlyEventQuota: form.quota.trim() === '' ? null : Number(form.quota),
          suspended: form.suspended,
          ...(form.suspended ? { suspendedReason: form.reason.trim() || null } : {}),
        },
      }),
    ),
  onSuccess: () => {
    editing.value = null;
    qc.invalidateQueries({ queryKey: ['admin-orgs'] });
  },
});
const quotaValid = () => form.quota.trim() === '' || (/^\d+$/.test(form.quota.trim()) && Number(form.quota) <= 1e15);
</script>

<template>
  <section class="mt-6 rounded-xl border bg-card" aria-labelledby="orgs-title">
    <div class="flex items-center justify-between border-b px-4 py-2">
      <h2 id="orgs-title" class="text-sm font-semibold">Organizations</h2>
      <CreateOrgDialog><Button size="sm" variant="outline">New organization</Button></CreateOrgDialog>
    </div>
    <ErrorState v-if="q.error.value" :error="q.error.value" class="m-4" />
    <Table v-else>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead class="text-right">Members</TableHead>
          <TableHead class="text-right">Projects</TableHead>
          <TableHead class="text-right">Events this month</TableHead>
          <TableHead>Quota</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Created</TableHead>
          <TableHead class="w-20" />
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow v-for="o in q.data.value?.data ?? []" :key="o.id">
          <TableCell class="font-medium">{{ o.name }} <span class="text-xs text-muted-foreground">{{ o.slug }}</span></TableCell>
          <TableCell class="text-right tabular-nums">{{ o.members }}</TableCell>
          <TableCell class="text-right tabular-nums">{{ o.projects }}</TableCell>
          <TableCell class="text-right tabular-nums">{{ formatNumber(o.monthToDate) }}</TableCell>
          <TableCell class="tabular-nums">
            <template v-if="o.monthlyEventQuota !== null">
              {{ formatNumber(o.monthlyEventQuota) }}
              <Badge v-if="o.monthToDate >= o.monthlyEventQuota" variant="destructive" class="ml-1">reached</Badge>
            </template>
            <span v-else class="text-muted-foreground">unlimited</span>
          </TableCell>
          <TableCell>
            <Badge v-if="o.suspendedAt" variant="destructive" :title="o.suspendedReason ?? undefined">suspended</Badge>
            <Badge v-else variant="outline">active</Badge>
          </TableCell>
          <TableCell class="text-muted-foreground">{{ timeAgo(o.createdAt) }}</TableCell>
          <TableCell><Button variant="ghost" size="sm" @click="edit(o)">Limits</Button></TableCell>
        </TableRow>
      </TableBody>
    </Table>
  </section>

  <Dialog :open="!!editing" @update:open="(v) => !v && (editing = null)">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Limits for {{ editing?.name }}</DialogTitle>
        <DialogDescription>Changes reach ingestion within the key cache period (30 s by default) and are written to the organization's audit log.</DialogDescription>
      </DialogHeader>
      <form class="grid gap-4" @submit.prevent="quotaValid() && save.mutate()">
        <div class="grid gap-1.5">
          <Label for="quota">Monthly event quota</Label>
          <Input id="quota" v-model="form.quota" inputmode="numeric" placeholder="Unlimited" :aria-invalid="!quotaValid()" />
          <p class="text-xs text-muted-foreground">Accepted events per calendar month (UTC). Leave empty for no limit; 0 refuses all events.</p>
        </div>
        <div class="flex items-center gap-2">
          <Checkbox id="suspended" v-model="form.suspended" />
          <Label for="suspended">Suspend ingestion</Label>
        </div>
        <div v-if="form.suspended" class="grid gap-1.5">
          <Label for="reason">Reason (shown to the organization)</Label>
          <Input id="reason" v-model="form.reason" maxlength="500" />
        </div>
        <ErrorState v-if="save.error.value" :error="save.error.value" />
        <DialogFooter>
          <Button type="button" variant="outline" @click="editing = null">Cancel</Button>
          <Button type="submit" :disabled="save.isPending.value || !quotaValid()">Save</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
