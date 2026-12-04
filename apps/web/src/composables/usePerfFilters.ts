import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

export const PERF_RANGES = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 } as const;
export type PerfRange = keyof typeof PERF_RANGES;
export type PerfKind = 'all' | 'backend' | 'frontend';

/** Range / kind / environment filters for the performance pages, kept in the URL. */
export function usePerfFilters() {
  const route = useRoute();
  const router = useRouter();
  const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '');
  const range = ref<PerfRange>((q('range') in PERF_RANGES ? q('range') : '24h') as PerfRange);
  const kind = ref<PerfKind>((['all', 'backend', 'frontend'].includes(q('kind')) ? q('kind') : 'all') as PerfKind);
  const environment = ref(q('env'));
  watch([range, kind, environment], () =>
    router.replace({ query: { ...route.query, range: range.value === '24h' ? undefined : range.value, kind: kind.value === 'all' ? undefined : kind.value, env: environment.value || undefined } }),
  );
  /** Recomputed by each query run so "now" moves on refetch. */
  const params = () => ({
    from: new Date(Date.now() - PERF_RANGES[range.value]).toISOString(),
    kind: kind.value,
    ...(environment.value ? { environment: environment.value } : {}),
  });
  const key = computed(() => [range.value, kind.value, environment.value]);
  return { range, kind, environment, params, key };
}
