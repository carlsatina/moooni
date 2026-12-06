<script setup lang="ts">
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CARDS, type CardType } from './catalog';

const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ add: [type: CardType] }>();
const types = Object.keys(CARDS) as CardType[];
const groups = [
  { label: 'Organization', types: types.filter((t) => CARDS[t].scope === 'org') },
  { label: 'Project', types: types.filter((t) => CARDS[t].scope === 'project') },
];
function pick(t: CardType) {
  emit('add', t);
  open.value = false;
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Add a card</DialogTitle>
        <DialogDescription>Project cards show the first project until you pick one in the card's settings.</DialogDescription>
      </DialogHeader>
      <div v-for="g in groups" :key="g.label">
        <h3 class="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">{{ g.label }}</h3>
        <div class="grid gap-2 sm:grid-cols-2">
          <button
            v-for="t in g.types"
            :key="t"
            type="button"
            class="flex items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:border-primary hover:bg-accent focus-visible:outline-2 focus-visible:outline-primary"
            @click="pick(t)"
          >
            <component :is="CARDS[t].icon" class="mt-0.5 size-5 shrink-0 text-primary" />
            <span>
              <span class="block text-sm font-medium">{{ CARDS[t].label }}</span>
              <span class="block text-xs text-muted-foreground">{{ CARDS[t].description }}</span>
            </span>
          </button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
