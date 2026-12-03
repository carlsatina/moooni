<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { RouterLink, useRouter } from 'vue-router';
import { FolderKanban, Plus } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

const auth = useAuth();
const router = useRouter();
const qc = useQueryClient();
const orgId = computed(() => auth.currentOrg!.id);
const q = useQuery({
  queryKey: ['projects', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId: orgId.value } } })),
});

const open = ref(false);
const name = ref('');
const description = ref('');
const create = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/organizations/{orgId}/projects', {
        params: { path: { orgId: orgId.value } },
        body: { name: name.value, ...(description.value ? { description: description.value } : {}) },
      }),
    ),
  onSuccess: (res) => {
    qc.invalidateQueries({ queryKey: ['projects'] });
    open.value = false;
    router.push(`/projects/${res.data.id}`);
  },
});
</script>

<template>
  <PageHeader title="Projects" description="A project groups the applications, services and keys of one product.">
    <template #actions>
      <Dialog v-if="auth.can('project:manage')" v-model:open="open">
        <DialogTrigger as-child><Button><Plus class="size-4" /> New project</Button></DialogTrigger>
        <DialogContent class="sm:max-w-md">
          <DialogHeader><DialogTitle>New project</DialogTitle></DialogHeader>
          <form class="space-y-4" @submit.prevent="create.mutate()">
            <div class="space-y-1.5"><Label for="pname">Name</Label><Input id="pname" v-model="name" required maxlength="100" /></div>
            <div class="space-y-1.5"><Label for="pdesc">Description</Label><Textarea id="pdesc" v-model="description" maxlength="1000" rows="3" /></div>
            <ErrorState v-if="create.error.value" :error="create.error.value" />
            <DialogFooter><Button type="submit" :disabled="create.isPending.value">Create</Button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </template>
  </PageHeader>

  <ErrorState v-if="q.error.value" :error="q.error.value" />
  <div v-else-if="q.isPending.value" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
    <Skeleton v-for="i in 3" :key="i" class="h-24 rounded-xl" />
  </div>
  <EmptyState v-else-if="q.data.value?.data.length === 0" :icon="FolderKanban" title="No projects yet" description="Projects hold applications and their ingestion keys." />
  <div v-else class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
    <RouterLink
      v-for="p in q.data.value?.data"
      :key="p.id"
      :to="`/projects/${p.id}`"
      class="group rounded-xl border bg-card p-4 transition-colors hover:border-primary/40"
    >
      <div class="font-medium group-hover:text-primary">{{ p.name }}</div>
      <div class="mt-0.5 font-mono text-xs text-muted-foreground">{{ p.slug }}</div>
      <p v-if="p.description" class="mt-2 line-clamp-2 text-sm text-muted-foreground">{{ p.description }}</p>
      <div class="mt-3 text-xs text-muted-foreground">Created {{ timeAgo(p.createdAt) }}</div>
    </RouterLink>
  </div>
</template>
