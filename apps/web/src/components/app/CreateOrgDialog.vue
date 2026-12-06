<script setup lang="ts">
/** New organization (super administrators only): the creator becomes its owner and switches to it. */
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import ErrorState from '@/components/app/ErrorState.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

const auth = useAuth();
const router = useRouter();
const qc = useQueryClient();
const open = ref(false);
const name = ref('');

const create = useMutation({
  mutationFn: () => unwrap(api.POST('/api/v1/organizations', { body: { name: name.value.trim() } })),
  onSuccess: async (r) => {
    await auth.refresh();
    auth.selectOrg(r.data.id);
    qc.invalidateQueries({ queryKey: ['admin-orgs'] });
    open.value = false;
    name.value = '';
    router.push('/projects');
  },
});
</script>

<template>
  <Dialog v-model:open="open">
    <DialogTrigger as-child><slot /></DialogTrigger>
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>New organization</DialogTitle>
        <DialogDescription>A separate workspace with its own projects, members, keys and data. You become its owner.</DialogDescription>
      </DialogHeader>
      <form id="create-org" class="space-y-3" @submit.prevent="create.mutate()">
        <div class="space-y-1.5">
          <Label for="new-org-name">Name</Label>
          <Input id="new-org-name" v-model="name" required maxlength="100" placeholder="Acme Inc." autocomplete="off" />
        </div>
        <ErrorState v-if="create.error.value" :error="create.error.value" />
      </form>
      <DialogFooter>
        <Button type="submit" form="create-org" :disabled="create.isPending.value || !name.trim()">Create organization</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
