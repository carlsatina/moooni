<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeft, Pause, Pencil, Play, Trash2 } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime, formatDuration, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import StatCard from '@/components/app/StatCard.vue';
import EChart from '@/components/app/EChart.vue';
import MonitorStatus from '@/components/app/MonitorStatus.vue';
import MonitorDialog from '@/components/app/MonitorDialog.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import { Button } from '@/components/ui/button';

const props = defineProps<{ projectId: string; monitorId: string }>();
const auth = useAuth();
const qc = useQueryClient();
const router = useRouter();
const path = computed(() => ({ projectId: props.projectId, monitorId: props.monitorId }));
const canManage = computed(() => auth.can('alert:manage'));
const edit = ref(false);
const RANGES = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 } as const;
const range = ref<keyof typeof RANGES>('24h');

const monitor = useQuery({
  queryKey: ['monitor', path],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/monitors/{monitorId}', { params: { path: path.value } })),
  refetchInterval: () => (document.hidden ? false : 15_000),
});
const series = useQuery({
  queryKey: ['monitor-series', path, range],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/monitors/{monitorId}/series', { params: { path: path.value, query: { from: new Date(Date.now() - RANGES[range.value]).toISOString() } } })),
  refetchInterval: () => (document.hidden ? false : 60_000),
});
const outages = useQuery({
  queryKey: ['monitor-outages', path],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/monitors/{monitorId}/outages', { params: { path: path.value, query: { from: new Date(Date.now() - 90 * 86_400_000).toISOString() } } })),
});
const failures = useQuery({
  queryKey: ['monitor-failures', path],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/monitors/{monitorId}/checks', { params: { path: path.value, query: { failures: true, limit: 500, from: new Date(Date.now() - 7 * 86_400_000).toISOString() } } })),
});
const m = computed(() => monitor.data.value?.data);
const c = computed(() => (m.value?.check ?? {}) as Record<string, unknown>);
const target = computed(() => (c.value.kind === 'http' ? String(c.value.url) : c.value.kind === 'tcp' ? `${c.value.host}:${c.value.port}` : `${c.value.host} (${c.value.recordType ?? 'A'})`));
const certDays = computed(() => (m.value?.certExpiresAt ? Math.floor((new Date(m.value.certExpiresAt).getTime() - Date.now()) / 86_400_000) : null));

const chart = computed(() => {
  const p = series.data.value?.data.points ?? [];
  return {
    tooltip: { trigger: 'axis', valueFormatter: (v: number | null) => (v === null || v === undefined ? '—' : `${Math.round(v)} ms`) },
    legend: { top: 0, right: 0 },
    yAxis: { type: 'value', axisLabel: { formatter: '{value} ms' } },
    series: [
      { name: 'avg', type: 'line', showSymbol: false, areaStyle: { opacity: 0.1 }, data: p.map((x) => [x.ts, x.latencyAvg]) },
      { name: 'p95', type: 'line', showSymbol: false, lineStyle: { type: 'dotted' }, data: p.map((x) => [x.ts, x.latencyP95]) },
      // Buckets with failed checks: red marks on the baseline.
      { name: 'failed checks', type: 'scatter', symbolSize: 7, itemStyle: { color: '#ef4444' }, tooltip: { valueFormatter: () => 'failed' }, data: p.filter((x) => x.failures > 0).map((x) => [x.ts, 0]) },
    ],
  };
});

const toggle = useMutation({
  mutationFn: () => unwrap(api.PATCH('/api/v1/projects/{projectId}/monitors/{monitorId}', { params: { path: path.value }, body: { enabled: !m.value!.enabled } })),
  onSuccess: () => qc.invalidateQueries({ queryKey: ['monitor'] }),
});
const remove = () =>
  unwrap(api.DELETE('/api/v1/projects/{projectId}/monitors/{monitorId}', { params: { path: path.value } })).then(() => {
    qc.invalidateQueries({ queryKey: ['monitors'] });
    router.push(`/uptime?project=${props.projectId}`);
  });
const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v.toFixed(v === 100 ? 0 : 3)} %`);
</script>

<template>
  <RouterLink :to="`/uptime?project=${projectId}`" class="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft class="size-4" /> Uptime</RouterLink>
  <ErrorState v-if="monitor.error.value" :error="monitor.error.value" />
  <template v-if="m">
    <PageHeader :title="m.name" :description="target">
      <template #actions>
        <MonitorStatus :status="m.status" :maintenance="m.inMaintenance" with-label class="mr-2" />
        <template v-if="canManage">
          <Button variant="outline" size="sm" :disabled="toggle.isPending.value" @click="toggle.mutate()">
            <component :is="m.enabled ? Pause : Play" class="size-4" /> {{ m.enabled ? 'Pause' : 'Resume' }}
          </Button>
          <Button variant="outline" size="sm" @click="edit = true"><Pencil class="size-4" /> Edit</Button>
          <ConfirmDialog title="Delete monitor?" :description="`“${m.name}” and its check history will be deleted.`" confirm-label="Delete" :action="remove">
            <Button variant="outline" size="sm" aria-label="Delete monitor"><Trash2 class="size-4" /></Button>
          </ConfirmDialog>
        </template>
      </template>
    </PageHeader>

    <div v-if="m.status === 'down' || m.status === 'pending'" class="mb-4 rounded-xl border border-red-500/40 bg-red-500/5 p-3 text-sm">
      <strong>{{ m.status === 'down' ? 'Down' : 'Failing' }}</strong> since {{ formatDateTime(m.statusSince) }} ({{ timeAgo(m.statusSince) }}) — {{ m.lastError }}
    </div>

    <div class="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
      <StatCard v-for="(a, k) in m.availability" :key="k" :label="`Uptime ${k}`" :value="pct(a.uptimePct)" :hint="a.outages ? `${a.outages} outage${a.outages > 1 ? 's' : ''} · ${formatDuration(a.downtimeSec)} down` : 'no outages'" :tone="a.uptimePct !== null && a.uptimePct < 99 ? 'danger' : 'default'" />
      <StatCard label="Latency p95 (24 h)" :value="m.availability['24h']?.latencyP95 != null ? `${Math.round(m.availability['24h']!.latencyP95!)} ms` : '—'" :hint="m.availability['24h']?.latencyP50 != null ? `p50 ${Math.round(m.availability['24h']!.latencyP50!)} ms` : undefined" />
    </div>

    <div class="mb-4 rounded-xl border bg-card p-4">
      <div class="mb-2 flex items-center justify-between">
        <h2 class="font-medium">Response time</h2>
        <div class="flex gap-1">
          <Button v-for="r in Object.keys(RANGES)" :key="r" size="sm" :variant="range === r ? 'secondary' : 'ghost'" @click="range = r as keyof typeof RANGES">{{ r }}</Button>
        </div>
      </div>
      <EChart :option="chart" height="220px" />
    </div>

    <div class="grid gap-4 lg:grid-cols-2">
      <div class="rounded-xl border bg-card">
        <h2 class="border-b px-4 py-3 font-medium">Outages (90 days)</h2>
        <p v-if="!outages.data.value?.data.length" class="px-4 py-6 text-center text-sm text-muted-foreground">No outages recorded.</p>
        <div v-for="o in outages.data.value?.data ?? []" :key="o.from" class="border-b px-4 py-2 text-sm last:border-b-0">
          <div class="flex justify-between"><span>{{ formatDateTime(o.from) }}</span><span class="tabular-nums" :class="o.to ? 'text-muted-foreground' : 'font-medium text-red-600'">{{ o.to ? formatDuration(o.durationSec) : 'ongoing' }}</span></div>
          <div class="truncate text-xs text-muted-foreground">{{ o.error }}</div>
        </div>
      </div>
      <div class="rounded-xl border bg-card">
        <h2 class="border-b px-4 py-3 font-medium">Failed checks (7 days)</h2>
        <p v-if="!failures.data.value?.data.length" class="px-4 py-6 text-center text-sm text-muted-foreground">No failed checks.</p>
        <div class="max-h-80 overflow-y-auto">
          <div v-for="f in failures.data.value?.data ?? []" :key="f.ts" class="flex justify-between gap-3 border-b px-4 py-2 text-sm last:border-b-0">
            <span class="shrink-0 text-muted-foreground">{{ formatDateTime(f.ts) }}</span>
            <span class="truncate text-right">{{ f.error }}<template v-if="f.statusCode"> (HTTP {{ f.statusCode }})</template></span>
          </div>
        </div>
      </div>
    </div>

    <dl class="mt-4 grid grid-cols-2 gap-x-6 gap-y-1 rounded-xl border bg-card p-4 text-sm lg:grid-cols-4">
      <dt class="text-muted-foreground">Interval</dt><dd>{{ m.intervalSec }} s (retry {{ m.retryIntervalSec }} s)</dd>
      <dt class="text-muted-foreground">Down after</dt><dd>{{ m.failureThreshold }} failed checks</dd>
      <dt class="text-muted-foreground">Timeout</dt><dd>{{ m.timeoutMs }} ms</dd>
      <dt class="text-muted-foreground">Last check</dt><dd>{{ m.lastCheckedAt ? timeAgo(m.lastCheckedAt) : '—' }}</dd>
      <template v-if="m.certExpiresAt">
        <dt class="text-muted-foreground">TLS certificate</dt>
        <dd :class="certDays !== null && certDays < 14 ? 'text-amber-600' : ''">expires {{ formatDateTime(m.certExpiresAt) }} ({{ certDays }} days)</dd>
      </template>
    </dl>

    <MonitorDialog v-model:open="edit" :project-id="projectId" :monitor="m" />
  </template>
</template>
