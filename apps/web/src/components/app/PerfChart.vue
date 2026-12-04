<script setup lang="ts">
import { computed } from 'vue';
import EChart from '@/components/app/EChart.vue';

/** Throughput (bars, errors stacked) and p50 / p95 latency (lines). */
const props = defineProps<{ points: { ts: string; count: number; errors: number; p50: number | null; p95: number | null }[]; stepSeconds: number }>();
// Isolated values (a bucket between two empty ones) are invisible as a line without a symbol.
const sparse = computed(() => props.points.filter((p) => p.p50 !== null).length < 40);
// Bars sit in the middle of their bucket and the axis spans whole buckets, so the newest bucket is not clipped.
const half = computed(() => (props.stepSeconds * 1000) / 2);
const at = (ts: string) => Date.parse(ts) + half.value;
const option = computed(() => ({
  xAxis: {
    type: 'time',
    min: props.points.length ? Date.parse(props.points[0]!.ts) : undefined,
    max: props.points.length ? Date.parse(props.points[props.points.length - 1]!.ts) + 2 * half.value : undefined,
  },
  tooltip: { trigger: 'axis' },
  legend: { top: 0, left: 0 },
  grid: { left: 8, right: 8, top: 40, bottom: 4, containLabel: true },
  yAxis: [
    { type: 'value', axisLabel: { formatter: '{value} ms' } },
    { type: 'value', name: `per ${props.stepSeconds >= 3600 ? `${props.stepSeconds / 3600} h` : `${props.stepSeconds / 60} min`}`, splitLine: { show: false } },
  ],
  series: [
    { name: 'requests', type: 'bar', yAxisIndex: 1, barMaxWidth: 24, stack: 'c', itemStyle: { color: '#94a3b880' }, data: props.points.map((p) => [at(p.ts), p.count - p.errors]) },
    { name: 'errors', type: 'bar', yAxisIndex: 1, barMaxWidth: 24, stack: 'c', itemStyle: { color: '#ef4444b0' }, data: props.points.map((p) => [at(p.ts), p.errors]) },
    { name: 'p50', type: 'line', showSymbol: sparse.value, symbolSize: 5, data: props.points.map((p) => [at(p.ts), p.p50 === null ? null : Math.round(p.p50)]) },
    { name: 'p95', type: 'line', showSymbol: sparse.value, symbolSize: 5, lineStyle: { type: 'dashed' }, data: props.points.map((p) => [at(p.ts), p.p95 === null ? null : Math.round(p.p95)]) },
  ],
}));
</script>

<template>
  <EChart :option="option" height="260px" />
</template>
