<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { api, unwrap, type Monitor } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import ErrorState from './ErrorState.vue';
import { useBranding } from '@/stores/branding';

const brand = useBranding();
const props = defineProps<{ projectId: string; monitor?: Monitor | null }>();
const open = defineModel<boolean>('open', { required: true });
const qc = useQueryClient();

type Kind = 'http' | 'tcp' | 'dns';
const f = ref({
  name: '',
  kind: 'http' as Kind,
  url: 'https://',
  method: 'GET',
  expectedStatus: '200-399',
  keyword: '',
  keywordAbsent: false,
  jsonPath: '',
  jsonExpected: '',
  certExpiryDays: 14,
  host: '',
  port: 443,
  recordType: 'A',
  expected: '',
  intervalSec: 60,
  timeoutMs: 10_000,
  failureThreshold: 3,
});

watch(open, (v) => {
  if (!v) return;
  save.reset();
  test.reset();
  const m = props.monitor;
  const c = (m?.check ?? {}) as Record<string, unknown>;
  f.value = {
    name: m?.name ?? '',
    kind: (c.kind as Kind) ?? 'http',
    url: (c.url as string) ?? 'https://',
    method: (c.method as string) ?? 'GET',
    expectedStatus: (c.expectedStatus as string) ?? '200-399',
    keyword: (c.keyword as string) ?? '',
    keywordAbsent: !!c.keywordAbsent,
    jsonPath: (c.jsonPath as string) ?? '',
    jsonExpected: (c.jsonExpected as string) ?? '',
    certExpiryDays: (c.certExpiryDays as number) ?? 14,
    host: (c.host as string) ?? '',
    port: (c.port as number) ?? 443,
    recordType: (c.recordType as string) ?? 'A',
    expected: (c.expected as string) ?? '',
    intervalSec: m?.intervalSec ?? 60,
    timeoutMs: m?.timeoutMs ?? 10_000,
    failureThreshold: m?.failureThreshold ?? 3,
  };
});

const check = computed(() => {
  const v = f.value;
  if (v.kind === 'tcp') return { kind: 'tcp' as const, host: v.host.trim(), port: Number(v.port) };
  if (v.kind === 'dns') return { kind: 'dns' as const, host: v.host.trim(), recordType: v.recordType as 'A', ...(v.expected.trim() ? { expected: v.expected.trim() } : {}) };
  return {
    kind: 'http' as const,
    url: v.url.trim(),
    method: v.method as 'GET',
    expectedStatus: v.expectedStatus.trim() || '200-399',
    ...(v.keyword ? { keyword: v.keyword, keywordAbsent: v.keywordAbsent } : {}),
    ...(v.jsonPath ? { jsonPath: v.jsonPath, jsonExpected: v.jsonExpected } : {}),
    certExpiryDays: Number(v.certExpiryDays),
  };
});

const save = useMutation({
  mutationFn: () => {
    const body = { name: f.value.name.trim(), check: check.value, intervalSec: Number(f.value.intervalSec), timeoutMs: Number(f.value.timeoutMs), failureThreshold: Number(f.value.failureThreshold) };
    return props.monitor
      ? unwrap(api.PATCH('/api/v1/projects/{projectId}/monitors/{monitorId}', { params: { path: { projectId: props.projectId, monitorId: props.monitor.id } }, body }))
      : unwrap(api.POST('/api/v1/projects/{projectId}/monitors', { params: { path: { projectId: props.projectId } }, body }));
  },
  onSuccess: () => {
    qc.invalidateQueries({ queryKey: ['monitors'] });
    qc.invalidateQueries({ queryKey: ['monitor'] });
    open.value = false;
  },
});
const test = useMutation({
  mutationFn: () => unwrap(api.POST('/api/v1/projects/{projectId}/monitors/test', { params: { path: { projectId: props.projectId } }, body: { check: check.value, timeoutMs: Number(f.value.timeoutMs), ...(props.monitor ? { monitorId: props.monitor.id } : {}) } })), // an edited monitor is tested with its stored headers
});
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ monitor ? 'Edit monitor' : 'New monitor' }}</DialogTitle>
        <DialogDescription>Checks run from this {{ brand.branding.productName }} server. Private and internal addresses are refused unless allowed with UPTIME_ALLOW_CIDRS.</DialogDescription>
      </DialogHeader>
      <form id="monitor-form" class="grid gap-3" @submit.prevent="save.mutate()">
        <div class="grid grid-cols-[1fr_8rem] gap-3">
          <div class="grid gap-1.5"><Label for="m-name">Name</Label><Input id="m-name" v-model="f.name" required maxlength="120" placeholder="Shop homepage" /></div>
          <div class="grid gap-1.5">
            <Label>Type</Label>
            <Select v-model="f.kind">
              <SelectTrigger aria-label="Check type"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="http">HTTP(S)</SelectItem><SelectItem value="tcp">TCP port</SelectItem><SelectItem value="dns">DNS</SelectItem></SelectContent>
            </Select>
          </div>
        </div>
        <template v-if="f.kind === 'http'">
          <div class="grid grid-cols-[6rem_1fr] gap-3">
            <div class="grid gap-1.5">
              <Label>Method</Label>
              <Select v-model="f.method"><SelectTrigger aria-label="Method"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="GET">GET</SelectItem><SelectItem value="HEAD">HEAD</SelectItem><SelectItem value="POST">POST</SelectItem></SelectContent></Select>
            </div>
            <div class="grid gap-1.5"><Label for="m-url">URL</Label><Input id="m-url" v-model="f.url" required type="url" /></div>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div class="grid gap-1.5"><Label for="m-status">Expected status</Label><Input id="m-status" v-model="f.expectedStatus" placeholder="200-399" /></div>
            <div class="grid gap-1.5"><Label for="m-cert">Warn on certificate expiry (days)</Label><Input id="m-cert" v-model="f.certExpiryDays" type="number" min="0" max="365" /></div>
          </div>
          <div class="grid gap-1.5">
            <Label for="m-kw">Keyword in response (optional)</Label>
            <Input id="m-kw" v-model="f.keyword" placeholder="e.g. Add to cart" />
            <label v-if="f.keyword" class="flex items-center gap-2 text-sm"><Checkbox v-model="f.keywordAbsent" /> Fail when the keyword is present</label>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div class="grid gap-1.5"><Label for="m-jp">JSON path (optional)</Label><Input id="m-jp" v-model="f.jsonPath" placeholder="status.db" /></div>
            <div class="grid gap-1.5"><Label for="m-je">Expected value</Label><Input id="m-je" v-model="f.jsonExpected" placeholder="ok" :disabled="!f.jsonPath" /></div>
          </div>
        </template>
        <div v-else class="grid grid-cols-[1fr_8rem] gap-3">
          <div class="grid gap-1.5"><Label for="m-host">Host</Label><Input id="m-host" v-model="f.host" required placeholder="db.example.com" /></div>
          <div v-if="f.kind === 'tcp'" class="grid gap-1.5"><Label for="m-port">Port</Label><Input id="m-port" v-model="f.port" type="number" min="1" max="65535" required /></div>
          <div v-else class="grid gap-1.5">
            <Label>Record</Label>
            <Select v-model="f.recordType"><SelectTrigger aria-label="Record type"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="t in ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS']" :key="t" :value="t">{{ t }}</SelectItem></SelectContent></Select>
          </div>
          <div v-if="f.kind === 'dns'" class="col-span-2 grid gap-1.5"><Label for="m-exp">Expected value (optional)</Label><Input id="m-exp" v-model="f.expected" placeholder="203.0.113.10" /></div>
        </div>
        <div class="grid grid-cols-3 gap-3">
          <div class="grid gap-1.5"><Label for="m-int">Interval (s)</Label><Input id="m-int" v-model="f.intervalSec" type="number" min="20" max="86400" /></div>
          <div class="grid gap-1.5"><Label for="m-to">Timeout (ms)</Label><Input id="m-to" v-model="f.timeoutMs" type="number" min="1000" max="30000" step="500" /></div>
          <div class="grid gap-1.5"><Label for="m-th">Failures before down</Label><Input id="m-th" v-model="f.failureThreshold" type="number" min="1" max="10" /></div>
        </div>
        <div v-if="test.data.value" class="rounded-lg border p-2 text-sm" :class="test.data.value.data.ok ? 'border-emerald-500/40 text-emerald-700 dark:text-emerald-400' : 'border-red-500/40 text-red-700 dark:text-red-400'">
          {{ test.data.value.data.ok ? 'Check passed' : `Check failed: ${test.data.value.data.error}` }} · {{ test.data.value.data.latencyMs }} ms<template v-if="test.data.value.data.statusCode"> · HTTP {{ test.data.value.data.statusCode }}</template>
        </div>
        <ErrorState v-if="save.error.value || test.error.value" :error="save.error.value ?? test.error.value" />
      </form>
      <DialogFooter class="gap-2">
        <Button type="button" variant="outline" :disabled="test.isPending.value" @click="test.mutate()">{{ test.isPending.value ? 'Testing…' : 'Test now' }}</Button>
        <Button type="submit" form="monitor-form" :disabled="save.isPending.value">{{ monitor ? 'Save' : 'Create monitor' }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
