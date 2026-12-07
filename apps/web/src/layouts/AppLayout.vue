<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import { Activity, BarChart3, Bug, Building2, FolderKanban, LayoutDashboard, LogOut, Menu, Moon, ScrollText, Server, Settings, Sun, Users, X, History, HardDrive, BellRing, Siren, Gauge, LineChart, Palette, Plus, ShieldCheck } from '@lucide/vue';
import { useAuth } from '@/stores/auth';
import NotificationBell from '@/components/app/NotificationBell.vue';
import ProjectSwitcher from '@/components/app/ProjectSwitcher.vue';
import CreateOrgDialog from '@/components/app/CreateOrgDialog.vue';
import { useTheme } from '@/composables/useTheme';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useBranding } from '@/stores/branding';

const brand = useBranding();
const auth = useAuth();
const theme = useTheme();
const router = useRouter();
const route = useRoute();
const mobileOpen = ref(false);
watch(() => route.fullPath, () => (mobileOpen.value = false));

const nav = computed(() => [
  {
    section: null,
    items: [
      { to: '/', label: 'Overview', icon: LayoutDashboard, show: true },
      { to: '/projects', label: 'Projects', icon: FolderKanban, show: true },
      { to: '/issues', label: 'Issues', icon: Bug, show: auth.can('telemetry:read') },
      { to: '/analytics', label: 'Analytics', icon: BarChart3, show: auth.can('telemetry:read') },
      { to: '/performance', label: 'Performance', icon: Gauge, show: auth.can('telemetry:read') },
      { to: '/metrics', label: 'Metrics', icon: LineChart, show: auth.can('telemetry:read') },
      { to: '/logs', label: 'Logs', icon: ScrollText, show: auth.can('telemetry:read') },
      { to: '/infrastructure', label: 'Infrastructure', icon: HardDrive, show: auth.can('telemetry:read') },
      { to: '/uptime', label: 'Uptime', icon: Activity, show: auth.can('telemetry:read') },
      { to: '/incidents', label: 'Incidents', icon: Siren, show: auth.can('telemetry:read') },
      { to: '/alerts', label: 'Alerts', icon: BellRing, show: auth.can('telemetry:read') },
    ],
  },
  {
    section: 'Organization',
    items: [
      { to: '/members', label: 'Members', icon: Users, show: auth.can('member:read') },
      { to: '/audit', label: 'Audit log', icon: History, show: auth.can('audit:read') },
      { to: '/settings', label: 'Settings', icon: Settings, show: true },
    ],
  },
  {
    section: 'Platform',
    items: [
      { to: '/admin', label: 'System health', icon: Server, show: !!auth.me?.user.isSuperAdmin },
      { to: '/admin/accounts', label: 'Accounts', icon: ShieldCheck, show: !!auth.me?.user.isSuperAdmin },
      { to: '/admin/branding', label: 'Branding', icon: Palette, show: !!auth.me?.user.isSuperAdmin },
    ],
  },
]);

const isActive = (to: string) => (to === '/' || to === '/admin' ? route.path === to : route.path.startsWith(to));

const orgModel = computed({
  get: () => auth.currentOrg?.id ?? '',
  set: (id: string) => {
    auth.selectOrg(id);
    router.push('/');
  },
});

async function logout() {
  await auth.logout();
  router.push('/login');
}
</script>

<template>
  <div class="flex min-h-dvh">
    <aside
      class="fixed inset-y-0 left-0 z-40 flex w-60 flex-col border-r bg-sidebar transition-transform lg:translate-x-0"
      :class="mobileOpen ? 'translate-x-0' : '-translate-x-full'"
    >
      <div class="flex h-14 items-center gap-2 px-4">
        <template v-if="brand.wordmark">
          <img :src="brand.wordmark.light" class="h-9 w-auto dark:hidden" :alt="brand.branding.productName" />
          <img :src="brand.wordmark.dark" class="hidden h-9 w-auto dark:block" :alt="brand.branding.productName" />
        </template>
        <template v-else>
          <img :src="brand.logo" class="h-7 max-w-32 object-contain" alt="" />
          <span class="truncate font-semibold tracking-tight">{{ brand.branding.productName }}</span>
        </template>
        <Button variant="ghost" size="icon" class="ml-auto lg:hidden" aria-label="Close menu" @click="mobileOpen = false"><X class="size-4" /></Button>
      </div>
      <div class="flex gap-1.5 px-3 pb-3">
        <Select v-model="orgModel">
          <SelectTrigger class="w-full min-w-0 bg-background" aria-label="Organization">
            <Building2 class="size-4 text-muted-foreground" />
            <SelectValue placeholder="Organization" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="o in auth.me?.organizations ?? []" :key="o.id" :value="o.id">{{ o.name }}</SelectItem>
          </SelectContent>
        </Select>
        <CreateOrgDialog v-if="auth.me?.user.isSuperAdmin">
          <Button variant="outline" size="icon" class="shrink-0 bg-background" aria-label="New organization" title="New organization"><Plus class="size-4" /></Button>
        </CreateOrgDialog>
      </div>
      <nav class="flex-1 space-y-5 overflow-y-auto px-3 pb-4">
        <template v-for="group in nav" :key="group.section ?? 'main'">
          <div v-if="group.items.some((i) => i.show)">
            <div v-if="group.section" class="mb-1 px-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{{ group.section }}</div>
            <template v-for="item in group.items" :key="item.to">
              <RouterLink
                v-if="item.show"
                :to="item.to"
                class="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors"
                :class="isActive(item.to) ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'"
              >
                <component :is="item.icon" class="size-4" />
                {{ item.label }}
              </RouterLink>
            </template>
          </div>
        </template>
      </nav>
      <div v-if="brand.branding.showPoweredBy || brand.branding.supportUrl || brand.branding.supportEmail" class="flex items-center gap-1 border-t p-3 text-xs text-muted-foreground">
        <template v-if="brand.branding.supportUrl || brand.branding.supportEmail">
          <a :href="brand.branding.supportUrl ?? `mailto:${brand.branding.supportEmail}`" target="_blank" rel="noopener" class="hover:text-foreground">Help</a>
          <span v-if="brand.branding.showPoweredBy" aria-hidden="true">·</span>
        </template>
        <template v-if="brand.branding.showPoweredBy"><Activity class="size-3.5" /> Powered by Moooni v0.1</template>
      </div>
    </aside>
    <div v-if="mobileOpen" class="fixed inset-0 z-30 bg-black/40 lg:hidden" @click="mobileOpen = false" />

    <div class="flex min-w-0 flex-1 flex-col lg:pl-60">
      <header class="sticky top-0 z-20 flex h-14 items-center gap-2 border-b bg-background/85 px-4 backdrop-blur">
        <Button variant="ghost" size="icon" class="lg:hidden" aria-label="Open menu" @click="mobileOpen = true"><Menu class="size-4" /></Button>
        <ProjectSwitcher v-if="auth.currentOrg && route.meta.projectPicker" :key="auth.currentOrg.id" />
        <div class="ml-auto flex items-center gap-1">
          <NotificationBell />
          <Button variant="ghost" size="icon" :aria-label="theme.dark.value ? 'Light theme' : 'Dark theme'" @click="theme.toggle()">
            <Sun v-if="theme.dark.value" class="size-4" />
            <Moon v-else class="size-4" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button variant="ghost" class="gap-2 px-2">
                <span class="flex size-7 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                  {{ auth.me?.user.name.slice(0, 1).toUpperCase() }}
                </span>
                <span class="hidden text-sm sm:inline">{{ auth.me?.user.name }}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-56">
              <DropdownMenuLabel class="font-normal">
                <div class="text-sm font-medium">{{ auth.me?.user.name }}</div>
                <div class="truncate text-xs text-muted-foreground">{{ auth.me?.user.email }}</div>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem @select="router.push('/settings')"><Settings class="size-4" /> Account settings</DropdownMenuItem>
              <DropdownMenuItem @select="logout"><LogOut class="size-4" /> Sign out</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      <main class="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
        <RouterView v-if="auth.currentOrg" :key="auth.currentOrg.id" />
        <div v-else class="py-20 text-center text-sm text-muted-foreground">You are not a member of any organization yet. Ask an administrator to add you.</div>
      </main>
    </div>
  </div>
</template>
