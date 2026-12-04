<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { BellRing, Pencil, Plus, Send, Trash2, VolumeX } from '@lucide/vue';
import { api, unwrap, type AlertRule, type Channel } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { useProjectSelection } from '@/composables/useProjectSelection';
import { formatDateTime, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import AlertSeverityBadge from '@/components/app/AlertSeverityBadge.vue';
import RuleDialog from '@/components/app/RuleDialog.vue';
import ChannelDialog from '@/components/app/ChannelDialog.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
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
const canSilence = computed(() => auth.can('incident:manage'));

const rules = useQuery({
  queryKey: ['alert-rules', projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/alert-rules', { params: { path: { projectId: projectId.value } } })),
  enabled: () => !!projectId.value,
  refetchInterval: () => (document.hidden ? false : 30_000),
});
const channels = useQuery({
  queryKey: ['channels', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/channels', { params: { path: { orgId } } })),
});
const monitors = useQuery({
  queryKey: ['monitors', projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/monitors', { params: { path: { projectId: projectId.value } } })),
  enabled: () => !!projectId.value,
});
const silences = useQuery({
  queryKey: ['silences', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/silences', { params: { path: { orgId } } })),
});
const channelList = computed(() => channels.data.value?.data ?? []);
const channelName = (id: string) => channelList.value.find((c) => c.id === id)?.name ?? 'deleted channel';

const KIND_LABEL: Record<string, string> = {
  uptime_down: 'Monitor down',
  server_offline: 'Server offline',
  host_metric: 'Server metric',
  container_down: 'Container not running',
  error_new_issue: 'New error issue',
  error_spike: 'Error spike',
  log_match: 'Log pattern',
};
function describe(r: AlertRule): string {
  const c = r.config as Record<string, unknown>;
  switch (r.kind) {
    case 'host_metric':
      return `${String(c.metric ?? 'cpu')} ${c.op ?? '>'} ${c.threshold} over ${c.minutes ?? 5} min`;
    case 'error_spike':
      return `≥ ${c.threshold ?? 100} errors in ${c.minutes ?? 5} min`;
    case 'log_match':
      return `≥ ${c.threshold ?? 1} logs${c.search ? ` matching “${c.search}”` : ''} in ${c.minutes ?? 5} min`;
    case 'server_offline':
      return c.minutes ? `no data for ${c.minutes} min` : 'no data for 3 × the agent interval';
    case 'uptime_down':
      return (c.monitorIds as string[] | undefined)?.length ? `${(c.monitorIds as string[]).length} monitor(s)` : 'all monitors';
    default:
      return '';
  }
}

const ruleDialog = ref(false);
const editingRule = ref<AlertRule | null>(null);
const openRule = (r: AlertRule | null) => {
  editingRule.value = r;
  ruleDialog.value = true;
};
const toggleRule = useMutation({
  mutationFn: (r: AlertRule) => unwrap(api.PATCH('/api/v1/projects/{projectId}/alert-rules/{ruleId}', { params: { path: { projectId: projectId.value, ruleId: r.id } }, body: { enabled: !r.enabled } })),
  onSuccess: () => qc.invalidateQueries({ queryKey: ['alert-rules'] }),
});
const deleteRule = (r: AlertRule) => () =>
  unwrap(api.DELETE('/api/v1/projects/{projectId}/alert-rules/{ruleId}', { params: { path: { projectId: projectId.value, ruleId: r.id } } })).then(() => qc.invalidateQueries({ queryKey: ['alert-rules'] }));

const channelDialog = ref(false);
const editingChannel = ref<Channel | null>(null);
const openChannel = (c: Channel | null) => {
  editingChannel.value = c;
  channelDialog.value = true;
};
const testResult = ref<Record<string, { ok: boolean; error: string | null }>>({});
const testChannel = useMutation({
  mutationFn: (c: Channel) => unwrap(api.POST('/api/v1/organizations/{orgId}/channels/{channelId}/test', { params: { path: { orgId, channelId: c.id } } })).then((r) => ({ id: c.id, ...r.data })),
  onSuccess: (r) => {
    testResult.value = { ...testResult.value, [r.id]: { ok: r.ok, error: r.error } };
    qc.invalidateQueries({ queryKey: ['channels'] });
  },
});
const deleteChannel = (c: Channel) => () =>
  unwrap(api.DELETE('/api/v1/organizations/{orgId}/channels/{channelId}', { params: { path: { orgId, channelId: c.id } } })).then(() => qc.invalidateQueries({ queryKey: ['channels'] }));

const silenceOpen = ref(false);
const sil = ref({ hours: 2, projectId: 'all', ruleId: 'all', reason: '' });
const openSilence = () => {
  sil.value = { hours: 2, projectId: 'all', ruleId: 'all', reason: '' };
  createSilence.reset();
  silenceOpen.value = true;
};
const createSilence = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/organizations/{orgId}/silences', {
        params: { path: { orgId } },
        body: {
          endsAt: new Date(Date.now() + Number(sil.value.hours) * 3_600_000).toISOString(),
          ...(sil.value.projectId !== 'all' ? { projectId: sil.value.projectId } : {}),
          ...(sil.value.ruleId !== 'all' ? { ruleId: sil.value.ruleId } : {}),
          ...(sil.value.reason ? { reason: sil.value.reason } : {}),
        },
      }),
    ),
  onSuccess: () => {
    qc.invalidateQueries({ queryKey: ['silences'] });
    silenceOpen.value = false;
  },
});
const deleteSilence = (id: string) => () => unwrap(api.DELETE('/api/v1/organizations/{orgId}/silences/{silenceId}', { params: { path: { orgId, silenceId: id } } })).then(() => qc.invalidateQueries({ queryKey: ['silences'] }));
const projectName = (id: string | null) => (id ? (projects.data.value?.data.find((p) => p.id === id)?.name ?? 'deleted project') : 'all projects');
</script>

<template>
  <PageHeader title="Alerts" description="Rules decide when to open an incident; channels decide who hears about it." />
  <Tabs default-value="rules">
    <TabsList>
      <TabsTrigger value="rules">Rules</TabsTrigger>
      <TabsTrigger value="channels">Channels</TabsTrigger>
      <TabsTrigger value="silences">Silences</TabsTrigger>
    </TabsList>

    <TabsContent value="rules" class="mt-4">
      <div class="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Select v-model="projectId">
          <SelectTrigger class="w-48" aria-label="Project"><SelectValue placeholder="Project" /></SelectTrigger>
          <SelectContent><SelectItem v-for="p in projects.data.value?.data ?? []" :key="p.id" :value="p.id">{{ p.name }}</SelectItem></SelectContent>
        </Select>
        <Button v-if="canManage && projectId" @click="openRule(null)"><Plus class="size-4" /> New rule</Button>
      </div>
      <ErrorState v-if="rules.error.value" :error="rules.error.value" class="mb-3" />
      <EmptyState v-if="rules.data.value && !rules.data.value.data.length" :icon="BellRing" title="No alert rules" description="Add a rule, e.g. “Monitor is down” or “Disk above 90 %”, to open incidents and send notifications." />
      <div v-else-if="rules.data.value" class="overflow-hidden rounded-xl border bg-card">
        <div v-for="r in rules.data.value.data" :key="r.id" class="flex items-center gap-4 border-b px-4 py-3 last:border-b-0" :class="r.enabled ? '' : 'opacity-60'">
          <AlertSeverityBadge :severity="r.severity" />
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2 font-medium">
              <span class="truncate">{{ r.name }}</span>
              <span v-if="r.firing" class="rounded bg-red-500/15 px-1.5 text-xs text-red-700 dark:text-red-300">{{ r.firing }} firing</span>
              <span v-if="!r.enabled" class="rounded bg-muted px-1.5 text-xs">disabled</span>
            </div>
            <div class="truncate text-xs text-muted-foreground">
              {{ KIND_LABEL[r.kind] ?? r.kind }}<template v-if="describe(r)"> · {{ describe(r) }}</template>
              · {{ r.channelIds.length ? r.channelIds.map(channelName).join(', ') : 'in-app only' }}
            </div>
          </div>
          <template v-if="canManage">
            <Button variant="ghost" size="sm" :disabled="toggleRule.isPending.value" @click="toggleRule.mutate(r)">{{ r.enabled ? 'Disable' : 'Enable' }}</Button>
            <Button variant="ghost" size="icon" aria-label="Edit rule" @click="openRule(r)"><Pencil class="size-4" /></Button>
            <ConfirmDialog title="Delete alert rule?" :description="`“${r.name}” will stop alerting. Open incidents stay in the history.`" confirm-label="Delete" :action="deleteRule(r)">
              <Button variant="ghost" size="icon" aria-label="Delete rule"><Trash2 class="size-4" /></Button>
            </ConfirmDialog>
          </template>
        </div>
      </div>
    </TabsContent>

    <TabsContent value="channels" class="mt-4">
      <div class="mb-4 flex items-center justify-between gap-2">
        <p class="text-sm text-muted-foreground">Channels belong to the organization and can be used by any project's rules.</p>
        <Button v-if="canManage" @click="openChannel(null)"><Plus class="size-4" /> New channel</Button>
      </div>
      <ErrorState v-if="channels.error.value" :error="channels.error.value" class="mb-3" />
      <EmptyState v-if="channels.data.value && !channelList.length" :icon="Send" title="No channels" description="Add Slack, Discord, Teams, Telegram, e-mail or a webhook. In-app notifications work without a channel." />
      <div v-else-if="channelList.length" class="overflow-hidden rounded-xl border bg-card">
        <div v-for="c in channelList" :key="c.id" class="flex items-center gap-4 border-b px-4 py-3 last:border-b-0">
          <div class="min-w-0 flex-1">
            <div class="font-medium">{{ c.name }} <span class="ml-1 rounded bg-muted px-1.5 text-xs font-normal capitalize">{{ c.type }}</span></div>
            <div class="truncate text-xs text-muted-foreground">
              {{ c.summary }}
              <template v-if="c.lastDelivery"> · last {{ c.lastDelivery.status }} {{ timeAgo(c.lastDelivery.at) }}<span v-if="c.lastDelivery.status === 'failed'" class="text-red-600"> — {{ c.lastDelivery.error }}</span></template>
            </div>
            <div v-if="testResult[c.id]" class="text-xs" :class="testResult[c.id]!.ok ? 'text-emerald-600' : 'text-red-600'">{{ testResult[c.id]!.ok ? 'Test message sent' : `Test failed: ${testResult[c.id]!.error}` }}</div>
          </div>
          <template v-if="canManage">
            <Button variant="outline" size="sm" :disabled="testChannel.isPending.value" @click="testChannel.mutate(c)"><Send class="size-4" /> Test</Button>
            <Button variant="ghost" size="icon" aria-label="Edit channel" @click="openChannel(c)"><Pencil class="size-4" /></Button>
            <ConfirmDialog title="Delete channel?" :description="`Rules will stop notifying “${c.name}”.`" confirm-label="Delete" :action="deleteChannel(c)">
              <Button variant="ghost" size="icon" aria-label="Delete channel"><Trash2 class="size-4" /></Button>
            </ConfirmDialog>
          </template>
        </div>
      </div>
    </TabsContent>

    <TabsContent value="silences" class="mt-4">
      <div class="mb-4 flex items-center justify-between gap-2">
        <p class="text-sm text-muted-foreground">A silence mutes notifications for a while; alerts and incidents are still recorded.</p>
        <Button v-if="canSilence" @click="openSilence"><VolumeX class="size-4" /> Silence</Button>
      </div>
      <EmptyState v-if="silences.data.value && !silences.data.value.data.length" :icon="VolumeX" title="No silences" />
      <div v-else-if="silences.data.value" class="overflow-hidden rounded-xl border bg-card">
        <div v-for="x in silences.data.value.data" :key="x.id" class="flex items-center gap-4 border-b px-4 py-3 last:border-b-0" :class="x.active ? '' : 'opacity-60'">
          <div class="min-w-0 flex-1">
            <div class="font-medium">{{ x.reason || 'Silence' }} <span v-if="x.active" class="ml-1 rounded bg-sky-500/15 px-1.5 text-xs text-sky-700 dark:text-sky-300">active</span></div>
            <div class="text-xs text-muted-foreground">{{ projectName(x.projectId) }}<template v-if="x.ruleId"> · one rule</template> · until {{ formatDateTime(x.endsAt) }}</div>
          </div>
          <ConfirmDialog v-if="canSilence && x.active" title="End silence?" description="Notifications resume immediately." confirm-label="End silence" :action="deleteSilence(x.id)">
            <Button variant="ghost" size="sm">End</Button>
          </ConfirmDialog>
        </div>
      </div>
    </TabsContent>
  </Tabs>

  <RuleDialog v-if="projectId" v-model:open="ruleDialog" :project-id="projectId" :rule="editingRule" :channels="channelList" :monitors="monitors.data.value?.data ?? []" />
  <ChannelDialog v-model:open="channelDialog" :org-id="orgId" :channel="editingChannel" />

  <Dialog v-model:open="silenceOpen">
    <DialogContent class="sm:max-w-md">
      <DialogHeader><DialogTitle>Silence notifications</DialogTitle></DialogHeader>
      <form id="silence-form" class="grid gap-3" @submit.prevent="createSilence.mutate()">
        <div class="grid grid-cols-2 gap-3">
          <div class="grid gap-1.5">
            <Label>Project</Label>
            <Select v-model="sil.projectId"><SelectTrigger aria-label="Project to silence"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All projects</SelectItem><SelectItem v-for="p in projects.data.value?.data ?? []" :key="p.id" :value="p.id">{{ p.name }}</SelectItem></SelectContent></Select>
          </div>
          <div class="grid gap-1.5"><Label for="s-h">For (hours)</Label><Input id="s-h" v-model="sil.hours" type="number" min="0.25" max="720" step="0.25" required /></div>
        </div>
        <div v-if="sil.projectId !== 'all' && sil.projectId === projectId && rules.data.value?.data.length" class="grid gap-1.5">
          <Label>Rule</Label>
          <Select v-model="sil.ruleId"><SelectTrigger aria-label="Rule to silence"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All rules</SelectItem><SelectItem v-for="r in rules.data.value.data" :key="r.id" :value="r.id">{{ r.name }}</SelectItem></SelectContent></Select>
        </div>
        <div class="grid gap-1.5"><Label for="s-reason">Reason</Label><Input id="s-reason" v-model="sil.reason" maxlength="500" placeholder="Planned failover test" /></div>
        <ErrorState v-if="createSilence.error.value" :error="createSilence.error.value" />
      </form>
      <DialogFooter><Button type="submit" form="silence-form" :disabled="createSilence.isPending.value">Silence</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
