<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { RouterLink, useRouter } from 'vue-router';
import { Plus, ScrollText, Trash2 } from '@lucide/vue';
import { api, unwrap, type Application } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import CreateKeyDialog from '@/components/app/CreateKeyDialog.vue';
import ApiKeyTable from '@/components/app/ApiKeyTable.vue';
import CopyButton from '@/components/app/CopyButton.vue';
import RetentionEditor from '@/components/app/RetentionEditor.vue';
import IssueOwnersEditor from '@/components/app/IssueOwnersEditor.vue';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

const props = defineProps<{ projectId: string }>();
const auth = useAuth();
const router = useRouter();
const qc = useQueryClient();
const path = computed(() => ({ projectId: props.projectId }));

const project = useQuery({ queryKey: ['project', path], queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}', { params: { path: path.value } })) });
const apps = useQuery({
  queryKey: ['applications', path],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/applications', { params: { path: path.value } })),
});
const keys = useQuery({
  queryKey: ['api-keys', auth.currentOrg!.id, props.projectId],
  queryFn: () =>
    unwrap(api.GET('/api/v1/organizations/{orgId}/api-keys', { params: { path: { orgId: auth.currentOrg!.id }, query: { projectId: props.projectId } } })),
  enabled: auth.can('apikey:read'),
});

const appOpen = ref(false);
const appForm = ref<{ name: string; type: Application['type']; url: string }>({ name: '', type: 'WEBSITE', url: '' });
const createApp = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/projects/{projectId}/applications', {
        params: { path: path.value },
        body: { name: appForm.value.name, type: appForm.value.type, ...(appForm.value.url ? { url: appForm.value.url } : {}) },
      }),
    ),
  onSuccess: () => {
    appOpen.value = false;
    appForm.value = { name: '', type: 'WEBSITE', url: '' };
    qc.invalidateQueries({ queryKey: ['applications'] });
  },
});
const deleteApp = (id: string) =>
  unwrap(api.DELETE('/api/v1/applications/{applicationId}', { params: { path: { applicationId: id } } })).then(() =>
    qc.invalidateQueries({ queryKey: ['applications'] }),
  );

const rename = ref('');
const saveProject = useMutation({
  mutationFn: () => unwrap(api.PATCH('/api/v1/projects/{projectId}', { params: { path: path.value }, body: { name: rename.value } })),
  onSuccess: () => qc.invalidateQueries({ queryKey: ['project'] }),
});
const deleteProject = async () => {
  await unwrap(api.DELETE('/api/v1/projects/{projectId}', { params: { path: path.value } }));
  qc.invalidateQueries({ queryKey: ['projects'] });
  router.push('/projects');
};
const APP_TYPES: Application['type'][] = ['WEBSITE', 'FRONTEND', 'BACKEND', 'SERVICE', 'MOBILE'];
</script>

<template>
  <ErrorState v-if="project.error.value" :error="project.error.value" />
  <Skeleton v-else-if="project.isPending.value" class="h-10 w-64" />
  <template v-else-if="project.data.value">
    <PageHeader :title="project.data.value.data.name" :description="project.data.value.data.description ?? undefined">
      <template #actions>
        <Button variant="outline" as-child>
          <RouterLink :to="{ path: '/logs', query: { project: projectId } }"><ScrollText class="size-4" /> View logs</RouterLink>
        </Button>
      </template>
    </PageHeader>
    <div class="mb-4 flex items-center gap-2 text-xs text-muted-foreground">
      Project ID <code class="rounded bg-muted px-1.5 py-0.5 font-mono">{{ projectId }}</code>
      <CopyButton :text="projectId" />
    </div>

    <Tabs default-value="applications">
      <TabsList>
        <TabsTrigger value="applications">Applications</TabsTrigger>
        <TabsTrigger v-if="auth.can('apikey:read')" value="keys">Ingestion keys</TabsTrigger>
        <TabsTrigger v-if="auth.can('project:manage')" value="settings">Settings</TabsTrigger>
      </TabsList>

      <TabsContent value="applications" class="mt-4">
        <div class="mb-3 flex justify-end">
          <Dialog v-if="auth.can('project:manage')" v-model:open="appOpen">
            <DialogTrigger as-child><Button><Plus class="size-4" /> New application</Button></DialogTrigger>
            <DialogContent class="sm:max-w-md">
              <DialogHeader><DialogTitle>New application</DialogTitle></DialogHeader>
              <form class="space-y-4" @submit.prevent="createApp.mutate()">
                <div class="space-y-1.5"><Label for="aname">Name</Label><Input id="aname" v-model="appForm.name" required maxlength="100" /></div>
                <div class="space-y-1.5">
                  <Label>Type</Label>
                  <Select v-model="appForm.type">
                    <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem v-for="t in APP_TYPES" :key="t" :value="t">{{ t.toLowerCase() }}</SelectItem></SelectContent>
                  </Select>
                </div>
                <div class="space-y-1.5"><Label for="aurl">URL (optional)</Label><Input id="aurl" v-model="appForm.url" type="url" placeholder="https://" /></div>
                <ErrorState v-if="createApp.error.value" :error="createApp.error.value" />
                <DialogFooter><Button type="submit" :disabled="createApp.isPending.value">Create</Button></DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </div>
        <ErrorState v-if="apps.error.value" :error="apps.error.value" />
        <div v-else class="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow><TableHead>Name</TableHead><TableHead>Type</TableHead><TableHead>ID</TableHead><TableHead>URL</TableHead><TableHead class="w-10" /></TableRow>
            </TableHeader>
            <TableBody>
              <TableRow v-for="a in apps.data.value?.data ?? []" :key="a.id">
                <TableCell class="font-medium">{{ a.name }}</TableCell>
                <TableCell><Badge variant="secondary">{{ a.type.toLowerCase() }}</Badge></TableCell>
                <TableCell class="font-mono text-xs text-muted-foreground">{{ a.id }}</TableCell>
                <TableCell class="max-w-56 truncate text-sm text-muted-foreground">{{ a.url ?? '—' }}</TableCell>
                <TableCell>
                  <ConfirmDialog
                    v-if="auth.can('project:manage')"
                    :title="`Delete ${a.name}?`"
                    description="Keys bound to this application are deleted too. Stored telemetry is kept until retention removes it."
                    confirm-label="Delete"
                    :action="() => deleteApp(a.id)"
                  >
                    <Button variant="ghost" size="icon" aria-label="Delete application"><Trash2 class="size-4" /></Button>
                  </ConfirmDialog>
                </TableCell>
              </TableRow>
              <TableRow v-if="apps.data.value?.data.length === 0">
                <TableCell colspan="5" class="py-8 text-center text-sm text-muted-foreground">
                  No applications yet. Applications let you tell telemetry from different apps apart.
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      </TabsContent>

      <TabsContent value="keys" class="mt-4">
        <div class="mb-3 flex justify-end">
          <CreateKeyDialog
            v-if="auth.can('apikey:manage')"
            :org-id="auth.currentOrg!.id"
            :project-id="projectId"
            :applications="apps.data.value?.data ?? []"
            :types="['SERVER_INGEST', 'BROWSER_INGEST', 'AGENT']"
          />
        </div>
        <ErrorState v-if="keys.error.value" :error="keys.error.value" />
        <ApiKeyTable v-else :keys="keys.data.value?.data ?? []" :can-manage="auth.can('apikey:manage')" />
      </TabsContent>

      <TabsContent value="settings" class="mt-4 space-y-6">
        <form class="max-w-md space-y-3 rounded-xl border bg-card p-4" @submit.prevent="saveProject.mutate()">
          <Label for="rename">Project name</Label>
          <Input id="rename" v-model="rename" :placeholder="project.data.value?.data.name" required maxlength="100" />
          <ErrorState v-if="saveProject.error.value" :error="saveProject.error.value" />
          <Button type="submit" :disabled="saveProject.isPending.value">Save</Button>
        </form>
        <IssueOwnersEditor :project-id="projectId" />
        <RetentionEditor scope="project" :id="projectId" :editable="auth.can('project:manage')" class="max-w-3xl" />
        <div class="max-w-md rounded-xl border border-destructive/30 p-4">
          <div class="font-medium">Delete project</div>
          <p class="mt-1 text-sm text-muted-foreground">Deletes its applications, keys and stored logs. This cannot be undone.</p>
          <ConfirmDialog
            :title="`Delete ${project.data.value?.data.name}?`"
            description="All applications, ingestion keys and stored logs of this project will be deleted."
            confirm-label="Delete project"
            :action="deleteProject"
          >
            <Button variant="destructive" class="mt-3">Delete project</Button>
          </ConfirmDialog>
        </div>
      </TabsContent>
    </Tabs>
  </template>
</template>
