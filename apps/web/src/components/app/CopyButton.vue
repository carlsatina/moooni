<script setup lang="ts">
import { ref } from 'vue';
import { Check, Copy } from '@lucide/vue';
import { Button } from '@/components/ui/button';

const props = defineProps<{ text: string; label?: string }>();
const copied = ref(false);
async function copy() {
  await navigator.clipboard.writeText(props.text);
  copied.value = true;
  setTimeout(() => (copied.value = false), 1500);
}
</script>

<template>
  <Button variant="outline" size="sm" type="button" @click="copy">
    <Check v-if="copied" class="size-3.5" />
    <Copy v-else class="size-3.5" />
    {{ copied ? 'Copied' : (label ?? 'Copy') }}
  </Button>
</template>
