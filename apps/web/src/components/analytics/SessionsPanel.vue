<script setup lang="ts">
/**
 * Analytics → Sessions (ADR 0042): visits in the page's range and filters, newest first. A visit is one browser tab
 * until 30 minutes without activity; nothing links visits of the same person.
 */
import { computed, ref } from 'vue';
import { useInfiniteQuery } from '@tanstack/vue-query';
import { refDebounced } from '@vueuse/core';
import { Monitor, Search, Smartphone, Tablet } from '@lucide/vue';
import { api, unwrap, type AnalyticsQuery, type SessionRow } from '@/lib/api';
import { countryFlag, countryName, formatDuration, formatNumber, timeAgo } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import SessionAvatar from './SessionAvatar.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';

const props = defineProps<{ projectId: string; query: AnalyticsQuery }>();
const emit = defineEmits<{ open: [sessionId: string, row: SessionRow] }>();

const search = ref('');
const searchDebounced = refDebounced(search, 300);

const sessions = useInfiniteQuery({
  queryKey: ['analytics-sessions', () => props.projectId, () => props.query, searchDebounced],
  queryFn: ({ pageParam, signal }) =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/analytics/sessions', {
        params: {
          path: { projectId: props.projectId },
          query: { ...props.query, limit: 50, ...(searchDebounced.value.trim() ? { search: searchDebounced.value.trim() } : {}), ...(pageParam ? { cursor: pageParam } : {}) },
        },
        signal,
      }),
    ),
  initialPageParam: '',
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  enabled: () => !!props.projectId,
});
const rows = computed<SessionRow[]>(() => sessions.data.value?.pages.flatMap((p) => p.data) ?? []);
const total = computed(() => sessions.data.value?.pages[0]?.total ?? 0);

const DEVICE = { mobile: Smartphone, tablet: Tablet } as Record<string, typeof Monitor>;
const deviceIcon = (d: string | null) => (d && DEVICE[d]) || Monitor;
const deviceLabel = (d: string | null) => (d ? d[0]!.toUpperCase() + d.slice(1) : 'Unknown');
</script>

<template>
  <section class="rounded-xl border bg-card">
    <div class="flex flex-wrap items-center gap-3 border-b p-3">
      <div class="relative w-full max-w-sm">
        <Search class="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input v-model="search" class="pl-8" placeholder="Search pages, events, countries, browsers…" aria-label="Search sessions" />
      </div>
      <span class="ml-auto text-sm text-muted-foreground" data-testid="session-total">
        {{ formatNumber(total) }} {{ total === 1 ? 'session' : 'sessions' }}
      </span>
    </div>

    <ErrorState v-if="sessions.error.value" :error="sessions.error.value" class="m-3" />
    <div v-else-if="sessions.isPending.value" class="space-y-2 p-3"><Skeleton v-for="i in 6" :key="i" class="h-10 w-full" /></div>
    <p v-else-if="!rows.length" class="p-10 text-center text-sm text-muted-foreground">
      No sessions in this range{{ searchDebounced ? ' match your search' : '' }}. Sessions come from the browser SDK.
    </p>
    <div v-else class="overflow-x-auto">
      <table class="w-full text-sm">
        <thead class="text-left text-xs text-muted-foreground">
          <tr class="border-b">
            <th class="px-3 py-2 font-medium">Session</th>
            <th class="px-3 py-2 text-right font-medium">Views</th>
            <th class="px-3 py-2 text-right font-medium">Events</th>
            <th class="px-3 py-2 text-right font-medium">Duration</th>
            <th class="px-3 py-2 font-medium">Location</th>
            <th class="px-3 py-2 font-medium">Browser</th>
            <th class="px-3 py-2 font-medium">OS</th>
            <th class="px-3 py-2 font-medium">Device</th>
            <th class="px-3 py-2 font-medium">Last seen</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="r in rows"
            :key="r.sessionId"
            class="cursor-pointer border-b last:border-0 hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none"
            tabindex="0"
            data-testid="session-row"
            :aria-label="`Session: ${r.entry ?? 'events only'}, ${r.pageviews} views`"
            @click="emit('open', r.sessionId, r)"
            @keydown.enter="emit('open', r.sessionId, r)"
          >
            <td class="px-3 py-2">
              <div class="flex min-w-0 items-center gap-2.5">
                <SessionAvatar :id="r.sessionId" />
                <div class="min-w-0">
                  <div class="max-w-64 truncate font-medium">{{ r.entry ?? 'Events only' }}<span v-if="r.exit && r.exit !== r.entry" class="font-normal text-muted-foreground"> → {{ r.exit }}</span></div>
                  <div class="truncate text-xs text-muted-foreground">{{ r.referrer ? `from ${r.referrer}` : 'Direct' }}</div>
                </div>
              </div>
            </td>
            <td class="px-3 py-2 text-right tabular-nums">{{ formatNumber(r.pageviews) }}</td>
            <td class="px-3 py-2 text-right tabular-nums">{{ formatNumber(r.events) }}</td>
            <td class="px-3 py-2 text-right tabular-nums text-muted-foreground">{{ r.durationSec ? formatDuration(r.durationSec) : '–' }}</td>
            <td class="px-3 py-2 whitespace-nowrap"><span class="mr-1.5" aria-hidden="true">{{ countryFlag(r.country) }}</span>{{ countryName(r.country) }}</td>
            <td class="px-3 py-2 whitespace-nowrap">{{ r.browser ?? 'Unknown' }}</td>
            <td class="px-3 py-2 whitespace-nowrap">{{ r.os ?? 'Unknown' }}</td>
            <td class="px-3 py-2 whitespace-nowrap"><component :is="deviceIcon(r.device)" class="mr-1.5 inline size-4 align-[-3px] text-muted-foreground" />{{ deviceLabel(r.device) }}</td>
            <td class="px-3 py-2 whitespace-nowrap text-muted-foreground" :title="r.lastSeen">{{ timeAgo(r.lastSeen) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="sessions.hasNextPage.value" class="border-t p-3 text-center">
        <Button variant="outline" size="sm" :disabled="sessions.isFetchingNextPage.value" @click="sessions.fetchNextPage()">Load more</Button>
      </div>
    </div>
  </section>
</template>
