import { computed, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';

export const PERF_RANGES = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 } as const;
export type PerfRange = keyof typeof PERF_RANGES;
export type PerfKind = 'all' | 'backend' | 'frontend';
/** `all`, an application id, or `none` (transactions sent with keys not tied to an application). */
export type PerfApplication = string;

/** Range / kind / application / environment filters for the performance pages, kept in the URL. */
export function usePerfFilters() {
  const route = useRoute();
  const router = useRouter();
  const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '');
  const range = ref<PerfRange>((q('range') in PERF_RANGES ? q('range') : '24h') as PerfRange);
  const kind = ref<PerfKind>((['all', 'backend', 'frontend'].includes(q('kind')) ? q('kind') : 'all') as PerfKind);
  const application = ref<PerfApplication>(q('app') || 'all');
  const environment = ref(q('env'));
  watch([range, kind, application, environment], () =>
    router.replace({
      query: {
        ...route.query,
        range: range.value === '24h' ? undefined : range.value,
        kind: kind.value === 'all' ? undefined : kind.value,
        app: application.value === 'all' ? undefined : application.value,
        env: environment.value || undefined,
      },
    }),
  );
  /** Recomputed by each query run so "now" moves on refetch. */
  const params = () => ({
    from: new Date(Date.now() - PERF_RANGES[range.value]).toISOString(),
    kind: kind.value,
    ...(application.value !== 'all' ? { application: application.value } : {}),
    ...(environment.value ? { environment: environment.value } : {}),
  });
  const key = computed(() => [range.value, kind.value, application.value, environment.value]);
  return { range, kind, application, environment, params, key };
}

/** The project's applications, for the application filter and the names in grouped rows. */
export function useProjectApplications(projectId: MaybeRefOrGetter<string>) {
  const apps = useQuery({
    queryKey: ['applications', () => toValue(projectId)],
    queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/applications', { params: { path: { projectId: toValue(projectId) } } })),
    enabled: () => !!toValue(projectId),
  });
  return computed(() => apps.data.value?.data ?? []);
}
