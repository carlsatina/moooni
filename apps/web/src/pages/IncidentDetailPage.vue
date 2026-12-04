<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeft, Bell, CheckCircle2, Eye, MessageSquare, Search, Siren, UserRound, VolumeX, Wrench, XCircle } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime, formatDuration, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import CorrelationTimeline from '@/components/app/CorrelationTimeline.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import AlertSeverityBadge from '@/components/app/AlertSeverityBadge.vue';
import IncidentStatusBadge from '@/components/app/IncidentStatusBadge.vue';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const props = defineProps<{ incidentId: string }>();
const auth = useAuth();
const qc = useQueryClient();
const orgId = auth.currentOrg!.id;
const path = computed(() => ({ orgId, incidentId: props.incidentId }));
const canManage = computed(() => auth.can('incident:manage'));

const incident = useQuery({
  queryKey: ['incident', path],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/incidents/{incidentId}', { params: { path: path.value } })),
  refetchInterval: () => (document.hidden ? false : 10_000),
});
const members = useQuery({
  queryKey: ['members', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/members', { params: { path: { orgId } } })),
  enabled: () => canManage.value,
});
const i = computed(() => incident.data.value?.data);
const refresh = () => {
  qc.invalidateQueries({ queryKey: ['incident'] });
  qc.invalidateQueries({ queryKey: ['incidents'] });
};

const setStatus = useMutation({
  mutationFn: (status: 'ACKNOWLEDGED' | 'INVESTIGATING' | 'RESOLVED') => unwrap(api.POST('/api/v1/organizations/{orgId}/incidents/{incidentId}/status', { params: { path: path.value }, body: { status } })),
  onSuccess: refresh,
});
const assignee = computed({
  get: () => i.value?.assignee?.id ?? 'none',
  set: (v: string) => assign.mutate(v === 'none' ? null : v),
});
const assign = useMutation({
  mutationFn: (userId: string | null) => unwrap(api.POST('/api/v1/organizations/{orgId}/incidents/{incidentId}/assign', { params: { path: path.value }, body: { userId } })),
  onSuccess: refresh,
});
const comment = ref('');
const addComment = useMutation({
  mutationFn: () => unwrap(api.POST('/api/v1/organizations/{orgId}/incidents/{incidentId}/comments', { params: { path: path.value }, body: { text: comment.value } })),
  onSuccess: () => {
    comment.value = '';
    refresh();
  },
});

const EVENT: Record<string, { icon: unknown; text: (d: Record<string, unknown>) => string }> = {
  opened: { icon: Siren, text: (d) => `Incident opened by rule “${d.rule}”` },
  alert_fired: { icon: Bell, text: (d) => `Alert: ${d.label}${d.message ? ` — ${d.message}` : ''}` },
  alert_resolved: { icon: CheckCircle2, text: (d) => `Recovered: ${d.label}` },
  resolved: { icon: CheckCircle2, text: (d) => (d.auto ? 'Resolved automatically (all alerts recovered)' : 'Resolved') },
  status: { icon: Eye, text: (d) => `Status ${String(d.from).toLowerCase()} → ${String(d.to).toLowerCase()}` },
  assigned: { icon: UserRound, text: (d) => (d.assigneeId ? `Assigned to ${members.data.value?.data.find((m) => m.userId === d.assigneeId)?.name ?? 'a member'}` : 'Unassigned') },
  comment: { icon: MessageSquare, text: (d) => String(d.text) },
  notified: { icon: Bell, text: (d) => `Notification “${d.kind}” sent to ${d.channels} channel${d.channels === 1 ? '' : 's'}` },
  escalated: { icon: Siren, text: (d) => `Escalated to ${d.channels} channel${d.channels === 1 ? '' : 's'} (not acknowledged)` },
  suppressed: { icon: VolumeX, text: (d) => `Notifications suppressed (${d.reason})` },
};
const ev = (t: string) => EVENT[t] ?? { icon: Wrench, text: () => t };
const alertCount = computed(() => i.value?.alertList.length ?? 0);
const shownAlerts = ref(50);
</script>

<template>
  <RouterLink to="/incidents" class="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft class="size-4" /> Incidents</RouterLink>
  <ErrorState v-if="incident.error.value" :error="incident.error.value" />
  <template v-if="i">
    <PageHeader :title="i.title" :description="`${i.projectName} · opened ${formatDateTime(i.openedAt)} · ${formatDuration(((i.resolvedAt ? new Date(i.resolvedAt).getTime() : Date.now()) - new Date(i.openedAt).getTime()) / 1000)}`">
      <template #actions>
        <AlertSeverityBadge :severity="i.severity" />
        <IncidentStatusBadge :status="i.status" />
      </template>
    </PageHeader>

    <div v-if="canManage && i.status !== 'RESOLVED'" class="mb-4 flex flex-wrap items-center gap-2">
      <Button v-if="i.status === 'OPEN'" :disabled="setStatus.isPending.value" @click="setStatus.mutate('ACKNOWLEDGED')"><Eye class="size-4" /> Acknowledge</Button>
      <Button v-if="i.status !== 'INVESTIGATING'" variant="outline" :disabled="setStatus.isPending.value" @click="setStatus.mutate('INVESTIGATING')"><Search class="size-4" /> Investigating</Button>
      <Button variant="outline" :disabled="setStatus.isPending.value" @click="setStatus.mutate('RESOLVED')"><CheckCircle2 class="size-4" /> Resolve</Button>
      <Select v-model="assignee">
        <SelectTrigger class="w-48" aria-label="Assignee"><SelectValue placeholder="Assignee" /></SelectTrigger>
        <SelectContent>
          <SelectItem value="none">Unassigned</SelectItem>
          <SelectItem v-for="m in members.data.value?.data ?? []" :key="m.userId" :value="m.userId">{{ m.name }}</SelectItem>
        </SelectContent>
      </Select>
      <ErrorState v-if="setStatus.error.value || assign.error.value" :error="setStatus.error.value ?? assign.error.value" />
    </div>
    <p v-else-if="i.assignee" class="mb-4 text-sm text-muted-foreground">Assigned to {{ i.assignee.name }}</p>

    <div class="grid gap-4 lg:grid-cols-[1fr_22rem]">
      <div class="space-y-4">
        <div class="rounded-xl border bg-card">
          <h2 class="border-b px-4 py-3 font-medium">Alerts <span class="text-sm font-normal text-muted-foreground">({{ i.firing }} firing of {{ alertCount }})</span></h2>
          <div v-for="a in i.alertList.slice(0, shownAlerts)" :key="a.id" class="flex items-center gap-3 border-b px-4 py-2 text-sm last:border-b-0">
            <component :is="a.status === 'firing' ? XCircle : CheckCircle2" class="size-4 shrink-0" :class="a.status === 'firing' ? 'text-red-500' : 'text-emerald-500'" />
            <div class="min-w-0 flex-1">
              <div class="truncate">{{ a.label }}</div>
              <div v-if="a.message" class="truncate text-xs text-muted-foreground">{{ a.message }}</div>
            </div>
            <span class="shrink-0 text-xs text-muted-foreground">{{ a.status === 'firing' ? `since ${timeAgo(a.firedAt)}` : `recovered ${timeAgo(a.resolvedAt)}` }}</span>
          </div>
          <button v-if="alertCount > shownAlerts" class="w-full px-4 py-2 text-sm text-muted-foreground hover:text-foreground" @click="shownAlerts += 200">Show more ({{ alertCount - shownAlerts }})</button>
        </div>

        <CorrelationTimeline :org-id="orgId" :incident-id="i.id" :project-id="i.projectId" :live="i.status !== 'RESOLVED'" />

        <div class="rounded-xl border bg-card">
          <h2 class="border-b px-4 py-3 font-medium">Timeline</h2>
          <ol class="px-4 py-2">
            <li v-for="e in i.events" :key="e.id" class="flex gap-3 py-1.5 text-sm">
              <component :is="ev(e.type).icon" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div class="min-w-0 flex-1">
                <div :class="e.type === 'comment' ? 'whitespace-pre-wrap rounded-lg bg-muted px-3 py-2' : ''">{{ ev(e.type).text(e.data) }}</div>
                <div class="text-xs text-muted-foreground">{{ formatDateTime(e.ts) }}<template v-if="e.user"> · {{ e.user.name }}</template></div>
              </div>
            </li>
          </ol>
          <form v-if="canManage" class="flex gap-2 border-t p-3" @submit.prevent="comment.trim() && addComment.mutate()">
            <Textarea v-model="comment" rows="2" maxlength="5000" placeholder="Add a note for the team…" class="min-h-0" aria-label="Comment" />
            <Button type="submit" variant="outline" :disabled="!comment.trim() || addComment.isPending.value">Comment</Button>
          </form>
        </div>
      </div>

      <div class="rounded-xl border bg-card self-start">
        <h2 class="border-b px-4 py-3 font-medium">Notifications</h2>
        <p v-if="!i.deliveries.length" class="px-4 py-6 text-center text-sm text-muted-foreground">No channel notifications (in-app only, or suppressed).</p>
        <div v-for="(d, n) in i.deliveries" :key="n" class="border-b px-4 py-2 text-sm last:border-b-0">
          <div class="flex justify-between gap-2">
            <span class="truncate">{{ d.channel }} <span class="text-muted-foreground">· {{ d.kind }}</span></span>
            <span :class="d.status === 'sent' ? 'text-emerald-600' : d.status === 'failed' ? 'text-red-600' : 'text-amber-600'">{{ d.status }}</span>
          </div>
          <div class="text-xs text-muted-foreground">{{ formatDateTime(d.at) }}<template v-if="d.attempts > 1"> · {{ d.attempts }} attempts</template></div>
          <div v-if="d.error && d.status !== 'sent'" class="truncate text-xs text-red-600" :title="d.error">{{ d.error }}</div>
        </div>
      </div>
    </div>
  </template>
</template>
