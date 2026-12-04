<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { Bell } from '@lucide/vue';
import { api, unwrap, type InAppNotification } from '@/lib/api';
import { timeAgo } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

const qc = useQueryClient();
const router = useRouter();
const list = useQuery({
  queryKey: ['notifications'],
  queryFn: () => unwrap(api.GET('/api/v1/me/notifications', { params: { query: { limit: 15 } } })),
  refetchInterval: () => (document.hidden ? false : 30_000),
});
const unread = computed(() => list.data.value?.unread ?? 0);
const read = useMutation({
  mutationFn: (ids?: string[]) => unwrap(api.POST('/api/v1/me/notifications/read', { body: ids ? { ids } : {} })),
  onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications'] }),
});
const DOT: Record<string, string> = { critical: 'bg-red-500', warning: 'bg-amber-500', info: 'bg-sky-500', success: 'bg-emerald-500' };
function open(n: InAppNotification) {
  if (!n.read) read.mutate([n.id]);
  if (n.incidentId) router.push(`/incidents/${n.incidentId}`);
}
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button variant="ghost" size="icon" class="relative" :aria-label="unread ? `Notifications (${unread} unread)` : 'Notifications'">
        <Bell class="size-4" />
        <span v-if="unread" class="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold text-white">{{ unread > 99 ? '99+' : unread }}</span>
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="w-80">
      <DropdownMenuLabel class="flex items-center justify-between">
        Notifications
        <button v-if="unread" class="text-xs font-normal text-muted-foreground hover:text-foreground" @click.prevent="read.mutate(undefined)">Mark all read</button>
      </DropdownMenuLabel>
      <DropdownMenuSeparator />
      <p v-if="!list.data.value?.data.length" class="px-2 py-6 text-center text-sm text-muted-foreground">Nothing yet.</p>
      <DropdownMenuItem v-for="n in list.data.value?.data ?? []" :key="n.id" class="flex items-start gap-2" @select="open(n)">
        <span class="mt-1.5 size-2 shrink-0 rounded-full" :class="[DOT[n.severity] ?? 'bg-muted', n.read ? 'opacity-30' : '']" />
        <div class="min-w-0 flex-1">
          <div class="truncate text-sm" :class="n.read ? 'text-muted-foreground' : 'font-medium'">{{ n.title }}</div>
          <div class="truncate text-xs text-muted-foreground">{{ n.body }}</div>
          <div class="text-[11px] text-muted-foreground">{{ timeAgo(n.createdAt) }}</div>
        </div>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
