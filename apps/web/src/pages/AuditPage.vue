<script setup lang="ts">
import { computed } from 'vue';
import { useInfiniteQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

const auth = useAuth();
const orgId = auth.currentOrg!.id;
const q = useInfiniteQuery({
  queryKey: ['audit', orgId],
  queryFn: ({ pageParam }) =>
    unwrap(api.GET('/api/v1/organizations/{orgId}/audit-logs', { params: { path: { orgId }, query: { limit: 50, ...(pageParam ? { cursor: pageParam } : {}) } } })),
  initialPageParam: '' as string,
  getNextPageParam: (last) => last.nextCursor ?? undefined,
});
const rows = computed(() => q.data.value?.pages.flatMap((p) => p.data) ?? []);
</script>

<template>
  <PageHeader title="Audit log" description="Every configuration change in this organization, newest first." />
  <ErrorState v-if="q.error.value" :error="q.error.value" class="mb-3" />
  <div class="overflow-x-auto rounded-xl border bg-card">
    <Table>
      <TableHeader><TableRow><TableHead>When</TableHead><TableHead>Actor</TableHead><TableHead>Action</TableHead><TableHead>Target</TableHead><TableHead>Details</TableHead></TableRow></TableHeader>
      <TableBody>
        <TableRow v-for="r in rows" :key="r.id">
          <TableCell class="whitespace-nowrap text-sm text-muted-foreground">{{ formatDateTime(r.createdAt) }}</TableCell>
          <TableCell class="text-sm">{{ r.actor?.label ?? 'system' }}</TableCell>
          <TableCell><Badge variant="secondary" class="font-mono text-[11px]">{{ r.action }}</Badge></TableCell>
          <TableCell class="font-mono text-xs text-muted-foreground">{{ r.targetType }}<template v-if="r.targetId"> · {{ r.targetId.slice(0, 8) }}</template></TableCell>
          <TableCell class="max-w-80 truncate font-mono text-xs text-muted-foreground">{{ r.metadata ? JSON.stringify(r.metadata) : '' }}</TableCell>
        </TableRow>
        <TableRow v-if="!q.isPending.value && rows.length === 0"><TableCell colspan="5" class="py-8 text-center text-sm text-muted-foreground">No changes recorded yet.</TableCell></TableRow>
      </TableBody>
    </Table>
  </div>
  <div class="mt-3 flex justify-center">
    <Button v-if="q.hasNextPage.value" variant="outline" :disabled="q.isFetchingNextPage.value" @click="q.fetchNextPage()">Load more</Button>
  </div>
</template>
