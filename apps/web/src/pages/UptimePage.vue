<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { Activity, Plus, Trash2, Wrench } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { useProjectSelection } from '@/composables/useProjectSelection';
import { formatDateTime, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import StatCard from '@/components/app/StatCard.vue';
import MonitorDialog from '@/components/app/MonitorDialog.vue';
import MonitorStatus from '@/components/app/MonitorStatus.vue';
import CheckBars from '@/components/app/CheckBars.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import StatusPageManager from '@/components/app/StatusPageManager.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const auth = useAuth();
const qc = useQueryClient();
const orgId = auth.currentOrg!.id;
const { projectId, projects } = useProjectSelection(orgId);
const canManage = computed(() => auth.can('alert:manage'));
const dialog = ref(false);

const monitors = useQuery({
  queryKey: ['monitors', projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/monitors', { params: { path: { projectId: projectId.value } } })),
  enabled: () => !!projectId.value,
  refetchInterval: () => (document.hidden ? false : 15_000),
});
const rows = computed(() => monitors.data.value?.data ?? []);
const down = computed(() => rows.value.filter((m) => m.status === 'down').length);
const avgUptime = computed(() => {
  const v = rows.value.map((m) => m.uptime24h).filter((x): x is number => x !== null);
  return v.length ? `${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(2)} %` : '—';
});
const certSoon = computed(() => rows.value.filter((m) => m.certExpiresAt && new Date(m.certExpiresAt).getTime() - Date.now() < 14 * 86_400_000).length);
const target = (c: Record<string, unknown>) => (c.kind === 'http' ? String(c.url) : c.kind === 'tcp' ? `${c.host}:${c.port}` : `${c.host} (${c.recordType ?? 'A'})`);

// Maintenance windows
const windows = useQuery({
  queryKey: ['maintenance', projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/maintenance', { params: { path: { projectId: projectId.value } } })),
  enabled: () => !!projectId.value,
});
const mwOpen = ref(false);
const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const mw = ref({ name: '', startsAt: '', endsAt: '', recurrence: 'none', monitorId: 'all' });
const openMw = () => {
  const now = new Date();
  mw.value = { name: '', startsAt: local(now), endsAt: local(new Date(now.getTime() + 3_600_000)), recurrence: 'none', monitorId: 'all' };
  createMw.reset();
  mwOpen.value = true;
};
const createMw = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/projects/{projectId}/maintenance', {
        params: { path: { projectId: projectId.value } },
        body: {
          name: mw.value.name,
          startsAt: new Date(mw.value.startsAt).toISOString(),
          endsAt: new Date(mw.value.endsAt).toISOString(),
          recurrence: mw.value.recurrence as 'none',
          monitorIds: mw.value.monitorId === 'all' ? [] : [mw.value.monitorId],
        },
      }),
    ),
  onSuccess: () => {
    qc.invalidateQueries({ queryKey: ['maintenance'] });
    qc.invalidateQueries({ queryKey: ['monitors'] });
    mwOpen.value = false;
  },
});
const deleteMw = (id: string) => () =>
  unwrap(api.DELETE('/api/v1/projects/{projectId}/maintenance/{windowId}', { params: { path: { projectId: projectId.value, windowId: id } } })).then(() => {
    qc.invalidateQueries({ queryKey: ['maintenance'] });
    qc.invalidateQueries({ queryKey: ['monitors'] });
  });
const projectSlug = computed(() => projects.data.value?.data.find((p) => p.id === projectId.value)?.slug ?? 'status');
const monitorName = (id: string) => rows.value.find((m) => m.id === id)?.name ?? 'deleted monitor';
</script>

<template>
  <PageHeader title="Uptime" description="HTTP, TCP and DNS checks with availability history and SLA reports.">
    <template #actions>
      <Button v-if="canManage && projectId" @click="dialog = true"><Plus class="size-4" /> New monitor</Button>
    </template>
  </PageHeader>

  <EmptyState v-if="projects.data.value && projects.data.value.data.length === 0" :icon="Activity" title="No projects" description="Create a project first." />
  <template v-else>
    <ErrorState v-if="monitors.error.value" :error="monitors.error.value" class="mb-3" />

    <Tabs default-value="monitors">
      <TabsList>
        <TabsTrigger value="monitors">Monitors</TabsTrigger>
        <TabsTrigger value="maintenance">Maintenance windows</TabsTrigger>
        <TabsTrigger value="status-page">Status page</TabsTrigger>
      </TabsList>

      <TabsContent value="monitors" class="mt-4">
        <div v-if="rows.length" class="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard label="Monitors" :value="rows.length" />
          <StatCard label="Down" :value="down" :tone="down ? 'danger' : 'success'" />
          <StatCard label="Average uptime (24 h)" :value="avgUptime" />
          <StatCard label="Certificates expiring < 14 d" :value="certSoon" :tone="certSoon ? 'warning' : 'default'" />
        </div>
        <div v-if="monitors.isPending.value && projectId" class="rounded-xl border bg-card p-8 text-center text-sm text-muted-foreground">Loading…</div>
        <EmptyState v-else-if="!rows.length" :icon="Activity" title="No monitors yet" :description="canManage ? 'Add a monitor to check a website, API, port or DNS record every minute.' : 'Nobody has added a monitor to this project yet.'" />
        <div v-else class="overflow-hidden rounded-xl border bg-card">
          <RouterLink
            v-for="m in rows"
            :key="m.id"
            :to="`/uptime/${projectId}/monitors/${m.id}`"
            class="grid grid-cols-[minmax(14rem,2fr)_auto_6rem_6rem] items-center gap-4 border-b px-4 py-3 last:border-b-0 hover:bg-accent/40 max-lg:grid-cols-[1fr_6rem]"
          >
            <div class="flex min-w-0 items-center gap-3">
              <MonitorStatus :status="m.status" :maintenance="m.inMaintenance" />
              <div class="min-w-0">
                <div class="truncate font-medium">{{ m.name }}</div>
                <div class="truncate text-xs text-muted-foreground">
                  <span class="uppercase">{{ m.check.kind }}</span> · {{ target(m.check) }}
                  <template v-if="m.status === 'down' || m.status === 'pending'"> · <span class="text-red-600 dark:text-red-400">{{ m.lastError }}</span></template>
                  <template v-else-if="m.status === 'paused'"> · paused</template>
                  <template v-else-if="m.lastCheckedAt"> · checked {{ timeAgo(m.lastCheckedAt) }}</template>
                </div>
              </div>
            </div>
            <CheckBars :checks="m.recent" class="max-lg:hidden" />
            <span class="text-right text-sm tabular-nums text-muted-foreground max-lg:hidden">{{ m.lastLatencyMs !== null ? `${m.lastLatencyMs} ms` : '—' }}</span>
            <span class="text-right text-sm font-medium tabular-nums" :class="m.uptime24h !== null && m.uptime24h < 99 ? 'text-red-600 dark:text-red-400' : ''">
              {{ m.uptime24h !== null ? `${m.uptime24h.toFixed(2)} %` : '—' }}
            </span>
          </RouterLink>
        </div>
      </TabsContent>

      <TabsContent value="maintenance" class="mt-4">
        <div class="mb-3 flex items-center justify-between">
          <p class="text-sm text-muted-foreground">During a window, checks keep running but alerts are not sent and the time does not count against the SLA.</p>
          <Button v-if="canManage" variant="outline" @click="openMw"><Wrench class="size-4" /> Schedule maintenance</Button>
        </div>
        <EmptyState v-if="!(windows.data.value?.data.length)" :icon="Wrench" title="No maintenance windows" />
        <div v-else class="overflow-hidden rounded-xl border bg-card">
          <div v-for="w in windows.data.value!.data" :key="w.id" class="flex items-center gap-4 border-b px-4 py-3 last:border-b-0">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 font-medium">
                {{ w.name }}
                <span v-if="w.active" class="rounded bg-sky-500/15 px-1.5 text-xs text-sky-700 dark:text-sky-300">active</span>
                <span v-if="w.recurrence !== 'none'" class="rounded bg-muted px-1.5 text-xs">{{ w.recurrence }}</span>
              </div>
              <div class="text-xs text-muted-foreground">
                {{ formatDateTime(w.startsAt) }} → {{ formatDateTime(w.endsAt) }}
                · {{ w.monitorIds.length ? w.monitorIds.map(monitorName).join(', ') : 'all monitors and servers' }}
                <template v-if="w.nextStart && !w.active"> · next {{ formatDateTime(w.nextStart) }}</template>
              </div>
            </div>
            <ConfirmDialog v-if="canManage" title="Delete maintenance window?" :description="`“${w.name}” will be removed.`" confirm-label="Delete" :action="deleteMw(w.id)">
              <Button variant="ghost" size="icon" aria-label="Delete window"><Trash2 class="size-4" /></Button>
            </ConfirmDialog>
          </div>
        </div>
      </TabsContent>

      <TabsContent value="status-page" class="mt-4">
        <StatusPageManager v-if="projectId && monitors.data.value" :key="projectId" :project-id="projectId" :project-slug="projectSlug" :monitors="rows" />
      </TabsContent>
    </Tabs>

    <MonitorDialog v-if="projectId" v-model:open="dialog" :project-id="projectId" />

    <Dialog v-model:open="mwOpen">
      <DialogContent class="sm:max-w-md">
        <DialogHeader><DialogTitle>Schedule maintenance</DialogTitle></DialogHeader>
        <form id="mw-form" class="grid gap-3" @submit.prevent="createMw.mutate()">
          <div class="grid gap-1.5"><Label for="mw-name">Name</Label><Input id="mw-name" v-model="mw.name" required maxlength="120" placeholder="Database upgrade" /></div>
          <div class="grid grid-cols-2 gap-3">
            <div class="grid gap-1.5"><Label for="mw-from">Starts</Label><Input id="mw-from" v-model="mw.startsAt" type="datetime-local" required /></div>
            <div class="grid gap-1.5"><Label for="mw-to">Ends</Label><Input id="mw-to" v-model="mw.endsAt" type="datetime-local" required /></div>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div class="grid gap-1.5">
              <Label>Repeats</Label>
              <Select v-model="mw.recurrence"><SelectTrigger aria-label="Repeats"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="none">Once</SelectItem><SelectItem value="daily">Daily</SelectItem><SelectItem value="weekly">Weekly</SelectItem></SelectContent></Select>
            </div>
            <div class="grid gap-1.5">
              <Label>Applies to</Label>
              <Select v-model="mw.monitorId">
                <SelectTrigger aria-label="Applies to"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="all">Whole project</SelectItem><SelectItem v-for="m in rows" :key="m.id" :value="m.id">{{ m.name }}</SelectItem></SelectContent>
              </Select>
            </div>
          </div>
          <ErrorState v-if="createMw.error.value" :error="createMw.error.value" />
        </form>
        <DialogFooter><Button type="submit" form="mw-form" :disabled="createMw.isPending.value">Schedule</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </template>
</template>
