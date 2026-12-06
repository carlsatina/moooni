<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { DashboardCard, Project } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CARDS, PERIOD_LABEL, SIZE_LABEL, periodOf, type CardPeriod, type CardSize } from './catalog';

const props = defineProps<{ card: DashboardCard | null; projects: Project[] | undefined }>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ save: [card: DashboardCard] }>();

const FIRST = '__first__';
const form = ref({ title: '', size: 'sm' as CardSize, projectId: FIRST, period: '' as CardPeriod | '' });
const info = computed(() => (props.card ? CARDS[props.card.type] : null));
watch(
  () => [open.value, props.card] as const,
  ([o, c]) => {
    if (o && c) form.value = { title: c.title ?? '', size: c.size, projectId: c.projectId ?? FIRST, period: periodOf(c) ?? '' };
  },
  { immediate: true },
);
const missingProject = computed(() => form.value.projectId !== FIRST && !props.projects?.some((p) => p.id === form.value.projectId));

function save() {
  if (!props.card || !info.value) return;
  const { id, type } = props.card;
  const title = form.value.title.trim();
  emit('save', {
    id,
    type,
    size: form.value.size,
    ...(title ? { title } : {}),
    ...(info.value.scope === 'project' && form.value.projectId !== FIRST ? { projectId: form.value.projectId } : {}),
    ...(info.value.periods.length && form.value.period ? { period: form.value.period } : {}),
  });
  open.value = false;
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent v-if="card && info" class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{{ info.label }}</DialogTitle>
      </DialogHeader>
      <form class="space-y-4" @submit.prevent="save">
        <div class="space-y-1.5">
          <Label for="card-title">Title (optional)</Label>
          <Input id="card-title" v-model="form.title" :placeholder="info.label" maxlength="60" />
        </div>
        <div class="space-y-1.5">
          <Label for="card-size">Size</Label>
          <Select v-model="form.size">
            <SelectTrigger id="card-size" class="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem v-for="(l, s) in SIZE_LABEL" :key="s" :value="s">{{ l }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div v-if="info.scope === 'project'" class="space-y-1.5">
          <Label for="card-project">Project</Label>
          <Select v-model="form.projectId">
            <SelectTrigger id="card-project" class="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem :value="FIRST">First project</SelectItem>
              <SelectItem v-for="p in projects ?? []" :key="p.id" :value="p.id">{{ p.name }}</SelectItem>
              <SelectItem v-if="missingProject" :value="form.projectId" disabled>Unavailable project</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div v-if="info.periods.length" class="space-y-1.5">
          <Label for="card-period">Period</Label>
          <Select v-model="form.period">
            <SelectTrigger id="card-period" class="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem v-for="p in info.periods" :key="p" :value="p">{{ PERIOD_LABEL[p] }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" @click="open = false">Cancel</Button>
          <Button type="submit" :disabled="missingProject">Apply</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
