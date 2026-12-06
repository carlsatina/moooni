<script setup lang="ts">
/** Merge selected issues into one (ADR 0043): the user picks which one stays. */
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { formatNumber, timeAgo } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

interface Selected { id: string; title: string; culprit: string | null; timesSeen: number; lastSeen: string }
const props = defineProps<{ projectId: string; issues: Selected[]; open: boolean }>();
const emit = defineEmits<{ 'update:open': [boolean]; merged: [] }>();
const router = useRouter();
const qc = useQueryClient();

// Most events first; that one is kept by default.
const ordered = computed(() => [...props.issues].sort((a, b) => b.timesSeen - a.timesSeen));
const keep = ref('');
watch(
  () => [props.open, ordered.value] as const,
  ([open]) => {
    if (open) keep.value = ordered.value[0]?.id ?? '';
  },
  { immediate: true },
);
const total = computed(() => props.issues.reduce((n, i) => n + i.timesSeen, 0));

const merge = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/projects/{projectId}/issues/merge', {
        params: { path: { projectId: props.projectId } },
        body: { into: keep.value, issueIds: props.issues.map((i) => i.id).filter((id) => id !== keep.value) },
      }),
    ),
  onSuccess: (r) => {
    qc.invalidateQueries({ queryKey: ['issues'] });
    emit('merged');
    emit('update:open', false);
    router.push(`/issues/${r.data.id}`);
  },
});
</script>

<template>
  <Dialog :open="open" @update:open="(v) => emit('update:open', v)">
    <DialogContent class="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Merge {{ issues.length }} issues</DialogTitle>
        <DialogDescription>
          For errors that are the same bug but were grouped apart. Their {{ formatNumber(total) }} events and history move to the issue you keep,
          and new events of the others are counted there. This cannot be undone.
        </DialogDescription>
      </DialogHeader>
      <fieldset class="space-y-2">
        <legend class="mb-2 text-sm font-medium">Keep</legend>
        <label
          v-for="i in ordered"
          :key="i.id"
          class="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5"
        >
          <input v-model="keep" type="radio" name="keep" :value="i.id" class="mt-1 accent-primary" />
          <span class="min-w-0">
            <span class="block truncate font-medium">{{ i.title }}</span>
            <span class="block truncate text-xs text-muted-foreground">
              <span v-if="i.culprit" class="font-mono">{{ i.culprit }} · </span>{{ formatNumber(i.timesSeen) }} events · last {{ timeAgo(i.lastSeen) }}
            </span>
          </span>
        </label>
      </fieldset>
      <ErrorState v-if="merge.error.value" :error="merge.error.value" />
      <DialogFooter>
        <Button variant="outline" @click="emit('update:open', false)">Cancel</Button>
        <Button :disabled="!keep || merge.isPending.value" @click="merge.mutate()">Merge</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
