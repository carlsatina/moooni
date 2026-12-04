<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { api, unwrap, type AlertRule, type Channel, type Monitor } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import ErrorState from './ErrorState.vue';

const props = defineProps<{ projectId: string; rule?: AlertRule | null; channels: Channel[]; monitors: Monitor[] }>();
const open = defineModel<boolean>('open', { required: true });
const qc = useQueryClient();

const KINDS = [
  { value: 'uptime_down', label: 'Monitor is down', hint: 'Fires when an uptime monitor is confirmed down (after its failure threshold).' },
  { value: 'server_offline', label: 'Server stopped reporting', hint: 'Fires when an agent sends nothing for 3 × its interval (or the minutes you set).' },
  { value: 'host_metric', label: 'Server metric threshold', hint: 'Fires when the average over the window crosses the threshold (disk: fullest volume).' },
  { value: 'container_down', label: 'Container not running', hint: 'Fires when a container stops, restarts in a loop or reports unhealthy.' },
  { value: 'error_new_issue', label: 'New error issue', hint: 'Fires for each new (or regressed) issue; recovers when the issue is resolved.' },
  { value: 'error_spike', label: 'Error spike', hint: 'Fires when the project records at least N errors within the window.' },
  { value: 'log_match', label: 'Log pattern', hint: 'Fires when at least N logs match the search within the window.' },
] as const;

const f = ref({
  name: '',
  kind: 'uptime_down' as string,
  severity: 'critical',
  channelIds: [] as string[],
  monitorId: 'all',
  minutes: '' as string | number,
  metric: 'cpu',
  op: '>',
  threshold: 90 as number,
  search: '',
  minSeverity: '17',
  includeRegressions: true,
  group: 'rule',
  renotifyMinutes: 0,
  escalateAfterMinutes: '' as string | number,
  escalationChannelIds: [] as string[],
});
watch(open, (v) => {
  if (!v) return;
  save.reset();
  const r = props.rule;
  const c = (r?.config ?? {}) as Record<string, unknown>;
  f.value = {
    name: r?.name ?? '',
    kind: r?.kind ?? 'uptime_down',
    severity: r?.severity ?? 'critical',
    channelIds: [...(r?.channelIds ?? props.channels.map((x) => x.id))],
    monitorId: (c.monitorIds as string[] | undefined)?.[0] ?? 'all',
    minutes: (c.minutes as number | undefined) ?? '',
    metric: (c.metric as string) ?? 'cpu',
    op: (c.op as string) ?? '>',
    threshold: (c.threshold as number) ?? 90,
    search: (c.search as string) ?? '',
    minSeverity: String(c.minSeverity ?? 17),
    includeRegressions: (c.includeRegressions as boolean) ?? true,
    group: (c.group as string) ?? 'rule',
    renotifyMinutes: r?.renotifyMinutes ?? 0,
    escalateAfterMinutes: r?.escalateAfterMinutes ?? '',
    escalationChannelIds: [...(r?.escalationChannelIds ?? [])],
  };
});
watch(
  () => f.value.kind,
  (k) => {
    if (k === 'error_spike') f.value.threshold = 100;
    else if (k === 'log_match') f.value.threshold = 1;
    else if (k === 'host_metric' && f.value.threshold < 1) f.value.threshold = 90;
  },
);
const hint = computed(() => KINDS.find((k) => k.value === f.value.kind)?.hint);
const toggle = (list: string[], id: string, on: boolean) => {
  const i = list.indexOf(id);
  if (on && i < 0) list.push(id);
  if (!on && i >= 0) list.splice(i, 1);
};

const config = computed(() => {
  const v = f.value;
  const minutes = v.minutes === '' ? undefined : Number(v.minutes);
  const base: Record<string, unknown> = { group: v.group };
  switch (v.kind) {
    case 'uptime_down':
      return { ...base, ...(v.monitorId !== 'all' ? { monitorIds: [v.monitorId] } : {}) };
    case 'server_offline':
      return { ...base, ...(minutes ? { minutes } : {}) };
    case 'host_metric':
      return { ...base, metric: v.metric, op: v.op, threshold: Number(v.threshold), minutes: minutes ?? 5 };
    case 'error_new_issue':
      return { ...base, includeRegressions: v.includeRegressions };
    case 'error_spike':
      return { ...base, threshold: Number(v.threshold), minutes: minutes ?? 5 };
    case 'log_match':
      return { ...base, threshold: Number(v.threshold), minutes: minutes ?? 5, ...(v.search.trim() ? { search: v.search.trim() } : {}), minSeverity: Number(v.minSeverity) };
    default:
      return base;
  }
});

const save = useMutation({
  mutationFn: () => {
    const v = f.value;
    const body = {
      name: v.name.trim(),
      config: config.value as never,
      severity: v.severity as 'critical',
      channelIds: v.channelIds,
      renotifyMinutes: Number(v.renotifyMinutes) || 0,
      escalateAfterMinutes: v.escalateAfterMinutes === '' ? null : Number(v.escalateAfterMinutes),
      escalationChannelIds: v.escalationChannelIds,
    };
    return props.rule
      ? unwrap(api.PATCH('/api/v1/projects/{projectId}/alert-rules/{ruleId}', { params: { path: { projectId: props.projectId, ruleId: props.rule.id } }, body }))
      : unwrap(api.POST('/api/v1/projects/{projectId}/alert-rules', { params: { path: { projectId: props.projectId } }, body: { ...body, kind: v.kind as 'uptime_down' } }));
  },
  onSuccess: () => {
    qc.invalidateQueries({ queryKey: ['alert-rules'] });
    open.value = false;
  },
});
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ rule ? 'Edit alert rule' : 'New alert rule' }}</DialogTitle>
        <DialogDescription>{{ hint }}</DialogDescription>
      </DialogHeader>
      <form id="rule-form" class="grid gap-3" @submit.prevent="save.mutate()">
        <div class="grid gap-1.5"><Label for="r-name">Name</Label><Input id="r-name" v-model="f.name" required maxlength="120" placeholder="Website down" /></div>
        <div class="grid grid-cols-[1fr_8rem] gap-3">
          <div class="grid gap-1.5">
            <Label>Condition</Label>
            <Select v-model="f.kind" :disabled="!!rule">
              <SelectTrigger aria-label="Condition"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem v-for="k in KINDS" :key="k.value" :value="k.value">{{ k.label }}</SelectItem></SelectContent>
            </Select>
          </div>
          <div class="grid gap-1.5">
            <Label>Severity</Label>
            <Select v-model="f.severity"><SelectTrigger aria-label="Severity"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="critical">Critical</SelectItem><SelectItem value="warning">Warning</SelectItem><SelectItem value="info">Info</SelectItem></SelectContent></Select>
          </div>
        </div>

        <div v-if="f.kind === 'uptime_down'" class="grid gap-1.5">
          <Label>Monitors</Label>
          <Select v-model="f.monitorId">
            <SelectTrigger aria-label="Monitors"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="all">All monitors in the project</SelectItem><SelectItem v-for="m in monitors" :key="m.id" :value="m.id">{{ m.name }}</SelectItem></SelectContent>
          </Select>
        </div>
        <div v-if="f.kind === 'host_metric'" class="grid grid-cols-[1fr_4.5rem_6rem] gap-3">
          <div class="grid gap-1.5">
            <Label>Metric</Label>
            <Select v-model="f.metric"><SelectTrigger aria-label="Metric"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="cpu">CPU %</SelectItem><SelectItem value="memory">Memory %</SelectItem><SelectItem value="disk">Disk used %</SelectItem><SelectItem value="swap">Swap %</SelectItem><SelectItem value="load1">Load (1 min)</SelectItem></SelectContent></Select>
          </div>
          <div class="grid gap-1.5"><Label>Is</Label><Select v-model="f.op"><SelectTrigger aria-label="Comparison"><SelectValue /></SelectTrigger><SelectContent><SelectItem value=">">&gt;</SelectItem><SelectItem value="<">&lt;</SelectItem></SelectContent></Select></div>
          <div class="grid gap-1.5"><Label for="r-th">Threshold</Label><Input id="r-th" v-model="f.threshold" type="number" min="0" step="any" required /></div>
        </div>
        <div v-if="f.kind === 'log_match'" class="grid grid-cols-[1fr_8rem] gap-3">
          <div class="grid gap-1.5"><Label for="r-search">Search (optional)</Label><Input id="r-search" v-model="f.search" placeholder="payment failed" /></div>
          <div class="grid gap-1.5">
            <Label>Min. severity</Label>
            <Select v-model="f.minSeverity"><SelectTrigger aria-label="Minimum severity"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="9">Info</SelectItem><SelectItem value="13">Warn</SelectItem><SelectItem value="17">Error</SelectItem><SelectItem value="21">Fatal</SelectItem></SelectContent></Select>
          </div>
        </div>
        <div v-if="['error_spike', 'log_match', 'host_metric', 'server_offline'].includes(f.kind)" class="grid grid-cols-2 gap-3">
          <div v-if="f.kind !== 'host_metric' && f.kind !== 'server_offline'" class="grid gap-1.5"><Label for="r-count">At least (count)</Label><Input id="r-count" v-model="f.threshold" type="number" min="1" required /></div>
          <div class="grid gap-1.5">
            <Label for="r-min">{{ f.kind === 'server_offline' ? 'Offline after (minutes, optional)' : 'Window (minutes)' }}</Label>
            <Input id="r-min" v-model="f.minutes" type="number" min="1" :max="f.kind === 'server_offline' ? 1440 : 60" :placeholder="f.kind === 'server_offline' ? 'auto' : '5'" />
          </div>
        </div>
        <label v-if="f.kind === 'error_new_issue'" class="flex items-center gap-2 text-sm"><Checkbox v-model="f.includeRegressions" /> Also alert when a resolved issue comes back</label>

        <div class="grid gap-1.5">
          <Label>Notify</Label>
          <p v-if="!channels.length" class="text-sm text-muted-foreground">No channels yet — alerts still appear in-app. Add channels in the Channels tab.</p>
          <label v-for="c in channels" :key="c.id" class="flex items-center gap-2 text-sm">
            <Checkbox :model-value="f.channelIds.includes(c.id)" @update:model-value="(v: boolean | 'indeterminate') => toggle(f.channelIds, c.id, v === true)" />
            {{ c.name }} <span class="text-muted-foreground">({{ c.type }})</span>
          </label>
        </div>
        <details class="rounded-lg border px-3 py-2">
          <summary class="cursor-pointer text-sm font-medium">Grouping, reminders and escalation</summary>
          <div class="mt-3 grid gap-3">
            <div class="grid gap-1.5">
              <Label>Group alerts into</Label>
              <Select v-model="f.group"><SelectTrigger aria-label="Grouping"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="rule">One incident per rule</SelectItem><SelectItem value="project">One incident for the whole project</SelectItem></SelectContent></Select>
            </div>
            <div class="grid grid-cols-2 gap-3">
              <div class="grid gap-1.5"><Label for="r-renotify">Remind every (min, 0 = never)</Label><Input id="r-renotify" v-model="f.renotifyMinutes" type="number" min="0" max="10080" /></div>
              <div class="grid gap-1.5"><Label for="r-esc">Escalate if not acked after (min)</Label><Input id="r-esc" v-model="f.escalateAfterMinutes" type="number" min="1" max="10080" placeholder="never" /></div>
            </div>
            <div v-if="f.escalateAfterMinutes !== '' && channels.length" class="grid gap-1.5">
              <Label>Escalate to</Label>
              <label v-for="c in channels" :key="c.id" class="flex items-center gap-2 text-sm">
                <Checkbox :model-value="f.escalationChannelIds.includes(c.id)" @update:model-value="(v: boolean | 'indeterminate') => toggle(f.escalationChannelIds, c.id, v === true)" />
                {{ c.name }}
              </label>
            </div>
          </div>
        </details>
        <ErrorState v-if="save.error.value" :error="save.error.value" />
      </form>
      <DialogFooter><Button type="submit" form="rule-form" :disabled="save.isPending.value">{{ rule ? 'Save' : 'Create rule' }}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
