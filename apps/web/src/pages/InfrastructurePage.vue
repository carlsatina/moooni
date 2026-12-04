<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { Box, Server } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatBytes, formatRate, formatUptime, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import StatCard from '@/components/app/StatCard.vue';
import UsageBar from '@/components/app/UsageBar.vue';
import CopyButton from '@/components/app/CopyButton.vue';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useBranding } from '@/stores/branding';

const brand = useBranding();
const auth = useAuth();
const route = useRoute();
const router = useRouter();
const orgId = auth.currentOrg!.id;
const projectId = ref(typeof route.query.project === 'string' ? route.query.project : '');

const projects = useQuery({
  queryKey: ['projects', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId } } })),
});
watch(
  () => projects.data.value,
  (d) => {
    if (d && !d.data.some((p) => p.id === projectId.value)) projectId.value = d.data[0]?.id ?? '';
  },
  { immediate: true },
);
watch(projectId, () => router.replace({ query: projectId.value ? { project: projectId.value } : {} }));

const servers = useQuery({
  queryKey: ['servers', projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/servers', { params: { path: { projectId: projectId.value } } })),
  enabled: () => !!projectId.value,
  refetchInterval: () => (document.hidden ? false : 30_000),
});
const rows = computed(() => servers.data.value?.data ?? []);
const online = computed(() => rows.value.filter((r) => r.status === 'online').length);
const containers = computed(() => rows.value.reduce((n, r) => n + r.containers.running, 0));
const hot = computed(
  () => rows.value.filter((r) => r.status === 'online' && ((r.latest?.cpuPct ?? 0) >= 90 || (r.latest?.memPct ?? 0) >= 90 || (r.latest?.diskUsedPct ?? 0) >= 90)).length,
);
/** Signed release installer (ADR 0033): verifies the release with cosign, installs the binary and the systemd unit. */
const installScript = computed(
  () => `curl -fsSL https://github.com/carlsatina/moooni/releases/latest/download/install.sh \\
  | sudo MOOONI_URL=${location.origin} MOOONI_API_KEY=<agent key> sh`,
);
const install = computed(
  () => `docker run -d --name moooni-agent --restart unless-stopped \\
  -e MOOONI_URL=${location.origin} -e MOOONI_API_KEY=<agent key> -e MOOONI_HOST_ROOT=/host \\
  -v /:/host:ro -v /var/run/docker.sock:/var/run/docker.sock:ro \\
  --group-add "$(stat -c %g /var/run/docker.sock)" --pid host \\
  -v moooni-agent:/var/lib/moooni-agent moooni-agent`,
);
</script>

<template>
  <PageHeader title="Infrastructure" :description="`Servers and containers reporting through the ${brand.branding.productName} agent.`" />

  <EmptyState v-if="projects.data.value && projects.data.value.data.length === 0" :icon="Server" title="No projects" description="Create a project, then install the agent with an Agent key." />
  <template v-else>
    <div class="mb-4 flex flex-wrap items-center gap-2">
      <Select v-model="projectId">
        <SelectTrigger class="w-48" aria-label="Project"><SelectValue placeholder="Project" /></SelectTrigger>
        <SelectContent><SelectItem v-for="p in projects.data.value?.data ?? []" :key="p.id" :value="p.id">{{ p.name }}</SelectItem></SelectContent>
      </Select>
    </div>

    <ErrorState v-if="servers.error.value" :error="servers.error.value" class="mb-3" />

    <div v-if="rows.length" class="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <StatCard label="Servers" :value="rows.length" />
      <StatCard label="Online" :value="`${online} / ${rows.length}`" :tone="online < rows.length ? 'warning' : 'success'" />
      <StatCard label="Running containers" :value="containers" />
      <StatCard label="Over 90 % (CPU, memory or disk)" :value="hot" :tone="hot ? 'danger' : 'default'" />
    </div>

    <div v-if="servers.isPending.value && projectId" class="rounded-xl border bg-card p-8 text-center text-sm text-muted-foreground">Loading…</div>
    <div v-else-if="rows.length === 0" class="rounded-xl border bg-card p-6">
      <h2 class="font-medium">No servers yet</h2>
      <p class="mt-1 text-sm text-muted-foreground">
        Create an <strong>Agent</strong> API key for this project (Settings → API keys), then run the agent on each server. It registers itself
        with its first heartbeat.
      </p>
      <h3 class="mt-4 text-sm font-medium">Linux server (systemd)</h3>
      <p class="mt-1 text-xs text-muted-foreground">Checks the release signature with <a href="https://docs.sigstore.dev/cosign/system_config/installation/" target="_blank" rel="noopener" class="underline underline-offset-4">cosign</a> (install it first) and the checksums, then installs and starts the service.</p>
      <div class="relative mt-2">
        <pre class="overflow-x-auto rounded-lg bg-muted p-3 pr-12 text-xs">{{ installScript }}</pre>
        <CopyButton :text="installScript" label="Copy install command" class="absolute right-2 top-2" />
      </div>
      <h3 class="mt-4 text-sm font-medium">Docker</h3>
      <p class="mt-1 text-xs text-muted-foreground">Build the image from <code>agents/infrastructure-go</code> first (it is not published to a registry).</p>
      <div class="relative mt-2">
        <pre class="overflow-x-auto rounded-lg bg-muted p-3 pr-12 text-xs">{{ install }}</pre>
        <CopyButton :text="install" label="Copy command" class="absolute right-2 top-2" />
      </div>
    </div>
    <div v-else class="overflow-hidden rounded-xl border bg-card">
      <div class="grid grid-cols-[minmax(12rem,1.5fr)_repeat(3,minmax(6rem,1fr))_7rem_8rem_6rem] gap-4 border-b px-4 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground max-lg:hidden">
        <span>Server</span><span>CPU</span><span>Memory</span><span>Disk</span><span>Load</span><span>Network</span><span class="text-right">Containers</span>
      </div>
      <RouterLink
        v-for="r in rows"
        :key="r.id"
        :to="`/infrastructure/${projectId}/servers/${r.id}`"
        class="grid grid-cols-[minmax(12rem,1.5fr)_repeat(3,minmax(6rem,1fr))_7rem_8rem_6rem] items-center gap-4 border-b px-4 py-3 last:border-b-0 hover:bg-accent/40 max-lg:grid-cols-2 max-lg:gap-2"
      >
        <div class="flex min-w-0 items-start gap-3 max-lg:col-span-2">
          <span
            class="mt-1.5 size-2 shrink-0 rounded-full"
            :class="r.status === 'online' ? 'bg-emerald-500' : 'bg-red-500'"
            :title="r.status === 'online' ? 'Online' : `Offline — last seen ${timeAgo(r.lastSeenAt)}`"
          />
          <div class="min-w-0">
            <div class="truncate font-medium">{{ r.hostname }}</div>
            <div class="truncate text-xs text-muted-foreground">
              <template v-if="r.status === 'offline'">Offline · last seen {{ timeAgo(r.lastSeenAt) }}</template>
              <template v-else>
                {{ [r.platform, r.platformVersion].filter(Boolean).join(' ') || r.os || 'unknown OS' }}
                <template v-if="r.cores"> · {{ r.cores }} cores</template>
                <template v-if="r.memTotal"> · {{ formatBytes(r.memTotal) }}</template>
                <template v-if="r.latest?.uptimeSec"> · up {{ formatUptime(r.latest.uptimeSec) }}</template>
              </template>
              <span v-if="r.environment" class="ml-1 rounded bg-muted px-1.5">{{ r.environment }}</span>
            </div>
          </div>
        </div>
        <UsageBar :value="r.latest?.cpuPct" :label="`CPU ${r.hostname}`" />
        <UsageBar :value="r.latest?.memPct" :label="`Memory ${r.hostname}`" />
        <UsageBar :value="r.latest?.diskUsedPct" :label="`Disk ${r.hostname}`" />
        <span class="text-sm tabular-nums text-muted-foreground">{{ r.latest?.load1?.toFixed(2) ?? '—' }}</span>
        <span class="text-xs tabular-nums text-muted-foreground">↓ {{ formatRate(r.latest?.netRxBps) }}<br />↑ {{ formatRate(r.latest?.netTxBps) }}</span>
        <span class="flex items-center justify-end gap-1 text-sm tabular-nums" :title="`${r.containers.running} running of ${r.containers.total}`">
          <Box class="size-3.5 text-muted-foreground" />{{ r.dockerAvailable || r.containers.total ? `${r.containers.running}/${r.containers.total}` : '—' }}
        </span>
      </RouterLink>
    </div>
  </template>
</template>
