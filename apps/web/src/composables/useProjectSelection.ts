import { ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';

/** Project picker state kept in `?project=`; defaults to the first project of the organization. */
export function useProjectSelection(orgId: string) {
  const route = useRoute();
  const router = useRouter();
  const projectId = ref(typeof route.query.project === 'string' ? route.query.project : '');
  const projects = useQuery({
    queryKey: ['projects', orgId],
    queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId } } })),
  });
  watch(
    () => projects.data.value,
    (d) => {
      if (d && !d.data.some((p) => p.id === projectId.value)) projectId.value = d.data[0]?.id ?? '';
    },
    { immediate: true },
  );
  watch(projectId, () => router.replace({ query: { ...route.query, project: projectId.value || undefined } }));
  return { projectId, projects };
}
