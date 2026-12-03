<script setup lang="ts">
/** Lazy-loaded ECharts wrapper: the charts chunk is only fetched when a chart renders. */
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useResizeObserver } from '@vueuse/core';
import { useTheme } from '@/composables/useTheme';

const props = defineProps<{ option: Record<string, unknown>; height?: string }>();
const el = ref<HTMLDivElement | null>(null);
const chart = shallowRef<{ setOption: (o: unknown, notMerge?: boolean) => void; resize: () => void; dispose: () => void } | null>(null);
const { dark } = useTheme();

function themed(option: Record<string, unknown>) {
  const fg = dark.value ? '#a1a1aa' : '#71717a';
  const grid = dark.value ? '#2e2e36' : '#ececf0';
  return {
    backgroundColor: 'transparent',
    textStyle: { color: fg, fontFamily: 'inherit' },
    grid: { left: 8, right: 8, top: 24, bottom: 4, containLabel: true },
    tooltip: { trigger: 'axis', backgroundColor: dark.value ? '#1f1f26' : '#fff', borderColor: grid, textStyle: { color: dark.value ? '#e4e4e7' : '#18181b' } },
    xAxis: { type: 'time', axisLine: { lineStyle: { color: grid } }, axisLabel: { color: fg }, splitLine: { show: false } },
    yAxis: { type: 'value', axisLabel: { color: fg }, splitLine: { lineStyle: { color: grid } } },
    ...option,
  };
}

onMounted(async () => {
  const { init } = await import('@/lib/echarts');
  if (!el.value) return;
  const instance = init(el.value, undefined, { renderer: 'canvas' });
  instance.setOption(themed(props.option) as never, true);
  chart.value = instance as unknown as typeof chart.value;
});

watch([() => props.option, dark], () => chart.value?.setOption(themed(props.option), true), { deep: true });
useResizeObserver(el, () => chart.value?.resize());
onBeforeUnmount(() => chart.value?.dispose());
</script>

<template>
  <div ref="el" :style="{ height: height ?? '220px' }" class="w-full" />
</template>
