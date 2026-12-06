<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { KeyRound } from '@lucide/vue';
import { api, unwrap, type Application, type ApiKeyType } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import ErrorState from './ErrorState.vue';
import CopyButton from './CopyButton.vue';

const props = defineProps<{ orgId: string; projectId?: string; applications?: Application[]; types: ApiKeyType[] }>();
const qc = useQueryClient();
const open = ref(false);
const name = ref('');
const type = ref<ApiKeyType>(props.types[0]!);
const applicationId = ref('any');
const origins = ref('');
const rate = ref(1000);
const token = ref<string | null>(null);

watch(open, (v) => {
  if (v) {
    name.value = '';
    type.value = props.types[0]!;
    applicationId.value = 'any';
    origins.value = '';
    rate.value = 1000;
    token.value = null;
    create.reset();
  }
});

const TYPE_LABEL: Record<ApiKeyType, string> = {
  BROWSER_INGEST: 'Browser (public, write-only)',
  SERVER_INGEST: 'Server / backend ingestion',
  AGENT: 'Infrastructure agent',
  ADMIN_API: 'Management API (admin)',
  READ_ONLY: 'Management API (read-only)',
};

const create = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/organizations/{orgId}/api-keys', {
        params: { path: { orgId: props.orgId } },
        body: {
          name: name.value,
          type: type.value,
          ...(props.projectId ? { projectId: props.projectId } : {}),
          ...(applicationId.value !== 'any' ? { applicationId: applicationId.value } : {}),
          ...(type.value === 'BROWSER_INGEST' && origins.value.trim()
            ? { allowedOrigins: origins.value.split(/[\s,]+/).filter(Boolean) }
            : {}),
          ...(props.projectId ? { rateLimitPerSec: rate.value } : {}),
        },
      }),
    ),
  onSuccess: (res) => {
    token.value = res.token;
    qc.invalidateQueries({ queryKey: ['api-keys'] });
  },
});

const endpoint = computed(() => `${location.origin}/api/v1/ingest/logs`);
const snippet = computed(
  () => `curl -X POST ${endpoint.value} \\
  -H "Authorization: Bearer ${token.value}" \\
  -H "Content-Type: application/json" \\
  -d '{"events":[{"event_type":"LOG","severity":"INFO","service":"my-service","data":{"message":"Hello from Moooni"}}]}'`,
);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogTrigger as-child>
      <Button><KeyRound class="size-4" /> New key</Button>
    </DialogTrigger>
    <DialogContent class="sm:max-w-lg">
      <template v-if="!token">
        <DialogHeader>
          <DialogTitle>Create API key</DialogTitle>
          <DialogDescription>The secret is shown once. Only a hash is stored.</DialogDescription>
        </DialogHeader>
        <form class="space-y-4" @submit.prevent="create.mutate()">
          <div class="space-y-1.5"><Label for="kname">Name</Label><Input id="kname" v-model="name" required maxlength="100" placeholder="e.g. production backend" /></div>
          <div class="space-y-1.5">
            <Label>Type</Label>
            <Select v-model="type">
              <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem v-for="t in types" :key="t" :value="t">{{ TYPE_LABEL[t] }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div v-if="applications?.length" class="space-y-1.5">
            <Label>Bind to application</Label>
            <Select v-model="applicationId">
              <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="any">Any application in this project</SelectItem>
                <SelectItem v-for="a in applications" :key="a.id" :value="a.id">{{ a.name }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div v-if="type === 'BROWSER_INGEST'" class="space-y-1.5">
            <Label for="origins">Allowed origins</Label>
            <Textarea id="origins" v-model="origins" rows="2" placeholder="https://www.example.com https://app.example.com" />
            <p class="text-xs text-muted-foreground">Leave empty to accept any origin. Browser keys can only write telemetry.</p>
          </div>
          <div v-if="projectId" class="space-y-1.5">
            <Label for="rate">Rate limit (events / second)</Label>
            <Input id="rate" v-model.number="rate" type="number" min="1" max="100000" required />
          </div>
          <ErrorState v-if="create.error.value" :error="create.error.value" />
          <DialogFooter><Button type="submit" :disabled="create.isPending.value">Create key</Button></DialogFooter>
        </form>
      </template>
      <template v-else>
        <DialogHeader>
          <DialogTitle>Copy your key now</DialogTitle>
          <DialogDescription>You will not be able to see it again.</DialogDescription>
        </DialogHeader>
        <div class="flex items-center gap-2 rounded-md border bg-muted/50 p-2">
          <code class="min-w-0 flex-1 break-all font-mono text-xs">{{ token }}</code>
          <CopyButton :text="token ?? ''" />
        </div>
        <div v-if="projectId" class="space-y-2">
          <div class="text-sm font-medium">Send a test log</div>
          <pre class="overflow-x-auto rounded-md bg-muted p-3 font-mono text-[11px] leading-relaxed">{{ snippet }}</pre>
          <CopyButton :text="snippet" label="Copy command" />
        </div>
        <DialogFooter><Button @click="open = false">Done</Button></DialogFooter>
      </template>
    </DialogContent>
  </Dialog>
</template>
