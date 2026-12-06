import { computed, reactive } from 'vue';
import { useRoute } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';

/**
 * The selected project, shared by every project-scoped page and the project picker in the top bar. One choice per
 * organization, remembered in this browser; a `?project=` in the URL (a shared link) wins over the remembered one.
 * Until the project list has loaded the selection reads as '' (queries wait), and a project that is gone or not
 * visible falls back to the first one.
 */
const chosen = reactive<Record<string, string>>({});
const storageKey = (orgId: string) => `moooni.project.${orgId}`;

export function selectProject(orgId: string, projectId: string) {
  if (!projectId || chosen[orgId] === projectId) return;
  chosen[orgId] = projectId;
  localStorage.setItem(storageKey(orgId), projectId);
}

export function useProjects(orgId: string) {
  return useQuery({
    queryKey: ['projects', orgId],
    queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId } } })),
  });
}

export function useProjectSelection(orgId: string) {
  const route = useRoute();
  if (!(orgId in chosen)) chosen[orgId] = localStorage.getItem(storageKey(orgId)) ?? '';
  if (typeof route.query.project === 'string') selectProject(orgId, route.query.project);
  const projects = useProjects(orgId);
  const projectId = computed<string>({
    get: () => {
      const list = projects.data.value?.data;
      if (!list) return '';
      const id = chosen[orgId] ?? '';
      return list.some((p) => p.id === id) ? id : (list[0]?.id ?? '');
    },
    set: (id) => selectProject(orgId, id),
  });
  return { projectId, projects };
}
