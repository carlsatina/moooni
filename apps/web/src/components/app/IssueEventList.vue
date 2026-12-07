<script setup lang="ts">
/** Every occurrence of an issue, newest first, 25 at a time; choosing one shows it in the event view. */
import { computed } from 'vue';
import { useInfiniteQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { formatDateTime, timeAgo } from '@/lib/format';
import { Button } from '@/components/ui/button';

const props = defineProps<{ issueId: string; selectedId?: string; filters: string[] }>();
const emit = defineEmits<{ select: [eventId: string] }>();

const events = useInfiniteQuery({
  queryKey: ['issue-event-list', () => props.issueId, () => props.filters],
  queryFn: ({ pageParam }) =>
    unwrap(
      api.GET('/api/v1/issues/{issueId}/events', {
        params: { path: { issueId: props.issueId }, query: { limit: 25, ...(pageParam ? { cursor: pageParam } : {}), ...(props.filters.length ? { tag: props.filters } : {}) } },
      }),
    ),
  initialPageParam: '',
  getNextPageParam: (last) => last.nextCursor ?? undefined,
});
interface Client { browser?: string; os?: string }
const rows = computed(() =>
  (events.data.value?.pages.flatMap((p) => p.data) ?? []).map((e) => {
    const d = e.data as { client?: Client; request?: { url?: string; route?: string; method?: string }; exceptions?: { value?: string }[] };
    const client = d.client ? [d.client.browser, d.client.os].filter(Boolean).join(' · ') : '';
    const req = d.request ? `${d.request.method ? `${d.request.method} ` : ''}${d.request.route ?? d.request.url ?? ''}` : '';
    return { e, client, req, message: d.exceptions?.[0]?.value ?? '' };
  }),
);
</script>

<template>
  <div class="overflow-x-auto rounded-lg border" data-testid="issue-event-list">
    <table class="w-full text-xs">
      <thead class="border-b bg-muted/40 text-left text-muted-foreground">
        <tr><th class="px-3 py-1.5 font-medium">Time</th><th class="px-3 py-1.5 font-medium">Message</th><th class="px-3 py-1.5 font-medium">Release</th><th class="px-3 py-1.5 font-medium">Environment</th><th class="px-3 py-1.5 font-medium">Browser / request</th><th class="px-3 py-1.5 font-medium">User</th></tr>
      </thead>
      <tbody>
        <tr v-if="events.isPending.value"><td colspan="6" class="p-4 text-center text-muted-foreground">Loading…</td></tr>
        <tr v-else-if="!rows.length"><td colspan="6" class="p-4 text-center text-muted-foreground">No events match the filters.</td></tr>
        <tr
          v-for="r in rows"
          :key="r.e.eventId"
          class="cursor-pointer border-b last:border-b-0 hover:bg-accent/40"
          :class="r.e.eventId === selectedId ? 'bg-accent/60' : ''"
          tabindex="0"
          :aria-selected="r.e.eventId === selectedId"
          @click="emit('select', r.e.eventId)"
          @keydown.enter="emit('select', r.e.eventId)"
        >
          <td class="whitespace-nowrap px-3 py-1.5" :title="formatDateTime(r.e.ts)">{{ timeAgo(r.e.ts) }}</td>
          <td class="max-w-72 truncate px-3 py-1.5 font-mono" :title="r.message">{{ r.message }}</td>
          <td class="whitespace-nowrap px-3 py-1.5 font-mono">{{ r.e.release ?? '—' }}</td>
          <td class="whitespace-nowrap px-3 py-1.5">{{ r.e.environment ?? '—' }}</td>
          <td class="max-w-56 truncate px-3 py-1.5" :title="r.client || r.req">{{ r.client || r.req || '—' }}</td>
          <td class="max-w-40 truncate px-3 py-1.5 font-mono">{{ r.e.userId ?? '—' }}</td>
        </tr>
      </tbody>
    </table>
    <div v-if="events.hasNextPage.value" class="border-t p-2 text-center">
      <Button variant="ghost" size="sm" :disabled="events.isFetchingNextPage.value" @click="events.fetchNextPage()">Load more</Button>
    </div>
  </div>
</template>
