<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { Download } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { formatDateTime, formatNumber } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import MonthSelect from '@/components/app/MonthSelect.vue';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

/** Monthly usage of every organization and billing hook deliveries (ADR 0032); super administrators only. */
const month = ref(new Date().toISOString().slice(0, 7));
const report = useQuery({
  queryKey: ['admin-usage-report', month],
  queryFn: () => unwrap(api.GET('/api/v1/admin/usage/report', { params: { query: { month: month.value } } })),
});
const r = computed(() => report.data.value?.data);
const billing = useQuery({ queryKey: ['admin-billing'], queryFn: () => unwrap(api.GET('/api/v1/admin/billing', {})), refetchInterval: 30_000 });
const qc = useQueryClient();
const resend = useMutation({
  mutationFn: (reportId: string) => unwrap(api.POST('/api/v1/admin/billing/reports/{reportId}/resend', { params: { path: { reportId } } })),
  onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-billing'] }),
});
const variant = (s: string) => (s === 'sent' ? 'secondary' : s === 'failed' ? 'destructive' : 'outline') as 'secondary' | 'destructive' | 'outline';
</script>

<template>
  <section class="mt-6 rounded-xl border bg-card p-5" aria-labelledby="platform-usage-title">
    <div class="flex flex-wrap items-center gap-2">
      <h2 id="platform-usage-title" class="mr-auto font-semibold">Usage by organization</h2>
      <MonthSelect v-model="month" label="Usage month" />
      <Button as="a" variant="outline" size="sm" :href="`/api/v1/admin/usage/report.csv?month=${month}`" download><Download class="size-4" /> CSV</Button>
    </div>
    <ErrorState v-if="report.error.value" :error="report.error.value" class="mt-3" />
    <table v-else-if="r" class="mt-3 w-full text-sm" aria-label="Usage by organization">
      <thead class="text-left text-xs text-muted-foreground">
        <tr><th class="py-1 pr-3 font-medium">Organization</th><th class="py-1 pr-3 text-right font-medium">Events</th><th class="py-1 text-right font-medium">Quota</th></tr>
      </thead>
      <tbody>
        <tr v-for="o in r.organizations" :key="o.organizationId" class="border-t">
          <td class="py-1.5 pr-3">{{ o.name }} <Badge v-if="o.suspended" variant="destructive" class="ml-1">Suspended</Badge></td>
          <td class="py-1.5 pr-3 text-right tabular-nums">{{ formatNumber(o.events) }}</td>
          <td class="py-1.5 text-right tabular-nums text-muted-foreground">{{ o.monthlyEventQuota === null ? '—' : formatNumber(o.monthlyEventQuota) }}</td>
        </tr>
      </tbody>
      <tfoot class="border-t font-medium">
        <tr><td class="py-1.5 pr-3">Total</td><td class="py-1.5 pr-3 text-right tabular-nums">{{ formatNumber(r.events) }}</td><td /></tr>
      </tfoot>
    </table>

    <div class="mt-6 border-t pt-4">
      <h3 class="text-sm font-medium">Billing hook</h3>
      <ErrorState v-if="billing.error.value" :error="billing.error.value" class="mt-2" />
      <template v-else-if="billing.data.value">
        <p class="mt-1 text-sm text-muted-foreground">
          <template v-if="billing.data.value.configured">Monthly usage is sent to {{ billing.data.value.endpoint }} one hour after each month ends (UTC).</template>
          <template v-else>Off. Set BILLING_WEBHOOK_URL and BILLING_WEBHOOK_SECRET to send each organization's monthly usage to your billing system.</template>
        </p>
        <table v-if="billing.data.value.data.length" class="mt-3 w-full text-sm" aria-label="Billing deliveries">
          <thead class="text-left text-xs text-muted-foreground">
            <tr><th class="py-1 pr-3 font-medium">Month</th><th class="py-1 pr-3 font-medium">Organization</th><th class="py-1 pr-3 font-medium">Status</th><th class="py-1 pr-3 font-medium">Details</th><th /></tr>
          </thead>
          <tbody>
            <tr v-for="d in billing.data.value.data" :key="d.id" class="border-t">
              <td class="py-1.5 pr-3 tabular-nums">{{ d.period }}</td>
              <td class="py-1.5 pr-3">{{ d.organizationName }}</td>
              <td class="py-1.5 pr-3"><Badge :variant="variant(d.status)">{{ d.status }}</Badge></td>
              <td class="py-1.5 pr-3 text-xs text-muted-foreground">
                <template v-if="d.sentAt">Sent {{ formatDateTime(d.sentAt) }}</template>
                <template v-else>{{ d.attempts }} attempt{{ d.attempts === 1 ? '' : 's' }}{{ d.lastError ? ` · ${d.lastError}` : '' }}{{ d.status === 'pending' && d.attempts ? ` · next ${formatDateTime(d.nextAttemptAt)}` : '' }}</template>
              </td>
              <td class="py-1.5 text-right">
                <Button v-if="d.status !== 'pending'" variant="ghost" size="sm" :disabled="resend.isPending.value" @click="resend.mutate(d.id)">Send again</Button>
              </td>
            </tr>
          </tbody>
        </table>
        <ErrorState v-if="resend.error.value" :error="resend.error.value" class="mt-2" />
      </template>
    </div>
  </section>
</template>
