<script setup lang="ts">
import { ref } from 'vue';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import ErrorState from './ErrorState.vue';

const props = defineProps<{ title: string; description: string; confirmLabel?: string; action: () => Promise<unknown> }>();
const open = ref(false);
const busy = ref(false);
const error = ref<unknown>(null);
async function run() {
  busy.value = true;
  error.value = null;
  try {
    await props.action();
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
    <DialogTrigger as-child><slot /></DialogTrigger>
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{{ title }}</DialogTitle>
        <DialogDescription>{{ description }}</DialogDescription>
      </DialogHeader>
      <ErrorState v-if="error" :error="error" />
      <DialogFooter>
        <Button variant="outline" @click="open = false">Cancel</Button>
        <Button variant="destructive" :disabled="busy" @click="run">{{ confirmLabel ?? 'Confirm' }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
