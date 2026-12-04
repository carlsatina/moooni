<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap, type SystemStatus } from '@/lib/api';
import { formatBytes, formatCompact, formatNumber } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import StatCard from '@/components/app/StatCard.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import EChart from '@/components/app/EChart.vue';
import AdminOrganizations from '@/components/app/AdminOrganizations.vue';
import AdminBranding from '@/components/app/AdminBranding.vue';
import AdminUsage from '@/components/app/AdminUsage.vue';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useBranding } from '@/stores/branding';

const brand = useBranding();
const minutes = ref('60');
const q = useQuery({
  queryKey: ['admin-system', minutes],
  queryFn: () => unwrap(api.GET('/api/v1/admin/system', { params: { query: { minutes: Number(minutes.value) } } })),
  refetchInterval: 15_000,
});

type Series = SystemStatus['series'];
const byMetric = computed(() => {
  const m = new Map<string, Map<string, number>>();
  for (const p of (q.data.value?.series ?? []) as Series) {
    let s = m.get(p.metric);
    if (!s) m.set(p.metric, (s = new Map()));
    s.set(p.ts, p.value);
  }
  return m;
});
const total = (metric: string) => [...(byMetric.value.get(metric)?.values() ?? [])].reduce((a, b) => a + b, 0);
const line = (metric: string) => [...(byMetric.value.get(metric)?.entries() ?? [])].sort().map(([ts, v]) => [ts, v]);

const BUCKETS = [10, 50, 100, 250, 1000];
/** Approximate percentile from the coarse latency histogram (upper bucket bound). */
function percentile(prefix: string, p: number): string {
  const counts = [...BUCKETS.map((b) => total(`${prefix}.le_${b}`)), total(`${prefix}.le_inf`)];
  const n = counts.reduce((a, b) => a + b, 0);
  if (!n) return '—';
  let acc = 0;
  for (let i = 0; i < counts.length; i++) {
    acc += counts[i]!;
    if (acc / n >= p) return i < BUCKETS.length ? `≤ ${BUCKETS[i]} ms` : '> 1 s';
  }
  return '—';
}
const avg = (prefix: string) => {
  const c = total(`${prefix}.count`);
  return c ? `${(total(`${prefix}.sum`) / c).toFixed(1)} ms` : '—';
};

const throughput = computed(() => ({
  legend: { top: 0, right: 0, textStyle: { fontSize: 11 } },
  series: [
    { name: 'accepted', type: 'line', showSymbol: false, smooth: true, data: line('ingest.events.accepted'), color: '#6366f1' },
    { name: 'written', type: 'line', showSymbol: false, smooth: true, data: line('worker.events.written'), color: '#22c55e' },
    { name: 'rejected', type: 'line', showSymbol: false, data: line('ingest.events.rejected'), color: '#f59e0b' },
    { name: 'rate limited', type: 'line', showSymbol: false, data: line('ingest.events.rate_limited'), color: '#ef4444' },
    { name: 'shed (overload)', type: 'line', showSymbol: false, data: line('ingest.events.dropped_overload'), color: '#991b1b' },
  ],
}));
const latency = computed(() => {
  const ratio = (a: string, b: string) => {
    const den = byMetric.value.get(b);
    return line(a).map(([ts, v]) => [ts, den?.get(ts as string) ? (v as number) / den.get(ts as string)! : 0]);
  };
  return {
    legend: { top: 0, right: 0, textStyle: { fontSize: 11 } },
    yAxis: { type: 'value', axisLabel: { formatter: '{value} ms' } },
    series: [
      { name: 'ingest ack (avg)', type: 'line', showSymbol: false, data: ratio('ingest.latency_ms.sum', 'ingest.latency_ms.count'), color: '#6366f1' },
      { name: 'queue lag (avg)', type: 'line', showSymbol: false, data: ratio('worker.lag_ms.sum', 'worker.lag_ms.count'), color: '#f59e0b' },
      { name: 'db write (avg)', type: 'line', showSymbol: false, data: ratio('worker.write_ms.sum', 'worker.write_ms.count'), color: '#22c55e' },
    ],
  };
});
</script>

<template>
  <PageHeader title="System health" :description="`Self-monitoring of the ${brand.branding.productName} platform (refreshes every 15 seconds).`">
    <template #actions>
      <Select v-model="minutes">
        <SelectTrigger class="w-36" aria-label="Window"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="15">Last 15 min</SelectItem>
          <SelectItem value="60">Last hour</SelectItem>
          <SelectItem value="360">Last 6 hours</SelectItem>
          <SelectItem value="1440">Last 24 hours</SelectItem>
        </SelectContent>
      </Select>
    </template>
  </PageHeader>
  <ErrorState v-if="q.error.value" :error="q.error.value" class="mb-4" />
  <template v-if="q.data.value || q.isPending.value">
    <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <StatCard label="Queue depth" :value="q.data.value ? formatNumber(q.data.value.queue.pendingEvents) : null" :loading="q.isPending.value" :hint="q.data.value ? `${q.data.value.queue.pendingJobs} batches` : undefined" />
      <StatCard
        label="Oldest pending"
        :value="q.data.value ? (q.data.value.queue.oldestPendingAgeMs === null ? 'none' : `${(q.data.value.queue.oldestPendingAgeMs / 1000).toFixed(1)} s`) : null"
        :loading="q.isPending.value"
        :tone="(q.data.value?.queue.oldestPendingAgeMs ?? 0) > 60_000 ? 'warning' : 'default'"
      />
      <StatCard label="Dead-lettered batches" :value="q.data.value?.queue.deadLetterJobs" :loading="q.isPending.value" :tone="(q.data.value?.queue.deadLetterJobs ?? 0) > 0 ? 'danger' : 'default'" />
      <StatCard label="Events accepted" :value="formatCompact(total('ingest.events.accepted'))" :loading="q.isPending.value" :hint="`in window · rejected ${formatCompact(total('ingest.events.rejected'))}`" />
      <StatCard label="Ingest ack latency" :value="avg('ingest.latency_ms')" :loading="q.isPending.value" :hint="`p95 ${percentile('ingest.latency_ms', 0.95)} · p99 ${percentile('ingest.latency_ms', 0.99)}`" />
      <StatCard label="Queue lag" :value="avg('worker.lag_ms')" :loading="q.isPending.value" :hint="`p95 ${percentile('worker.lag_ms', 0.95)}`" />
      <StatCard label="Database size" :value="q.data.value ? formatBytes(q.data.value.storage.databaseBytes) : null" :loading="q.isPending.value" :hint="q.data.value ? `logs ${formatBytes(q.data.value.storage.logsBytes)}` : undefined" />
      <StatCard label="API process memory" :value="q.data.value ? formatBytes(q.data.value.process.rssBytes) : null" :loading="q.isPending.value" :hint="q.data.value ? `up ${Math.round(q.data.value.process.uptimeSec / 60)} min` : undefined" />
    </div>
    <div class="mt-6 grid gap-6 lg:grid-cols-2">
      <section class="rounded-xl border bg-card p-4">
        <h2 class="mb-2 text-sm font-semibold">Events per minute</h2>
        <EChart :option="throughput" />
      </section>
      <section class="rounded-xl border bg-card p-4">
        <h2 class="mb-2 text-sm font-semibold">Latency</h2>
        <EChart :option="latency" />
      </section>
    </div>
    <div v-if="q.data.value" class="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <StatCard label="Organizations" :value="q.data.value.totals.organizations" />
      <StatCard label="Users" :value="q.data.value.totals.users" />
      <StatCard label="Projects" :value="q.data.value.totals.projects" />
      <StatCard label="Active API keys" :value="q.data.value.totals.apiKeys" />
    </div>
  </template>
  <AdminOrganizations />
  <AdminUsage />
  <AdminBranding />
</template>
