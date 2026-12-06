<script setup lang="ts">
import { ref, watch } from 'vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import ErrorState from '@/components/app/ErrorState.vue';

/** Asks for a dashboard name (create, rename, save a copy). `action` runs on submit; errors stay in the dialog. */
const props = defineProps<{ title: string; description?: string; confirmLabel: string; initial?: string; action: (name: string) => Promise<unknown> }>();
const open = defineModel<boolean>('open', { required: true });
const name = ref('');
const busy = ref(false);
const error = ref<unknown>(null);
watch(open, (o) => {
  if (o) {
    name.value = props.initial ?? '';
    error.value = null;
  }
});
async function submit() {
  if (!name.value.trim()) return;
  busy.value = true;
  error.value = null;
  try {
    await props.action(name.value.trim());
    open.value = false;
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{{ title }}</DialogTitle>
        <DialogDescription v-if="description">{{ description }}</DialogDescription>
      </DialogHeader>
      <form class="space-y-4" @submit.prevent="submit">
        <div class="space-y-1.5">
          <Label for="dashboard-name">Name</Label>
          <Input id="dashboard-name" v-model="name" maxlength="60" placeholder="On call" autofocus />
        </div>
        <ErrorState v-if="error" :error="error" />
        <DialogFooter>
          <Button type="button" variant="outline" @click="open = false">Cancel</Button>
          <Button type="submit" :disabled="busy || !name.trim()">{{ confirmLabel }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
