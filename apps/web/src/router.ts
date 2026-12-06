import { createRouter, createWebHistory } from 'vue-router';
import { useAuth } from '@/stores/auth';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/setup', component: () => import('@/pages/SetupPage.vue'), meta: { public: true } },
    { path: '/login', component: () => import('@/pages/LoginPage.vue'), meta: { public: true } },
    { path: '/invite/:token', component: () => import('@/pages/InvitePage.vue'), props: true, meta: { public: true } },
    { path: '/forgot-password', component: () => import('@/pages/ForgotPasswordPage.vue'), meta: { public: true } },
    { path: '/status/:slug', component: () => import('@/pages/StatusPublicPage.vue'), props: true, meta: { public: true, anonymous: true } },
    { path: '/reset-password/:token', component: () => import('@/pages/ResetPasswordPage.vue'), props: true, meta: { public: true } },
    {
      path: '/',
      component: () => import('@/layouts/AppLayout.vue'),
      children: [
        { path: '', component: () => import('@/pages/OverviewPage.vue') },
        { path: 'projects', component: () => import('@/pages/ProjectsPage.vue') },
        { path: 'projects/:projectId', component: () => import('@/pages/ProjectDetailPage.vue'), props: true },
        { path: 'issues', component: () => import('@/pages/IssuesPage.vue'), meta: { projectPicker: true } },
        { path: 'issues/:issueId', component: () => import('@/pages/IssueDetailPage.vue'), props: true },
        { path: 'analytics', component: () => import('@/pages/AnalyticsPage.vue'), meta: { projectPicker: true } },
        { path: 'analytics/sessions', component: () => import('@/pages/AnalyticsPage.vue'), meta: { projectPicker: true } },
        { path: 'metrics', component: () => import('@/pages/MetricsPage.vue'), meta: { projectPicker: true } },
        { path: 'logs', component: () => import('@/pages/LogsPage.vue'), meta: { projectPicker: true } },
        { path: 'infrastructure', component: () => import('@/pages/InfrastructurePage.vue'), meta: { projectPicker: true } },
        {
          path: 'infrastructure/:projectId/servers/:serverId',
          component: () => import('@/pages/ServerDetailPage.vue'),
          props: true,
        },
        { path: 'uptime', component: () => import('@/pages/UptimePage.vue'), meta: { projectPicker: true } },
        { path: 'uptime/:projectId/monitors/:monitorId', component: () => import('@/pages/MonitorDetailPage.vue'), props: true },
        { path: 'performance', component: () => import('@/pages/PerformancePage.vue'), meta: { projectPicker: true } },
        { path: 'performance/:projectId/transaction', component: () => import('@/pages/TransactionPage.vue'), props: true },
        { path: 'traces/:traceId', component: () => import('@/pages/TracePage.vue'), props: true },
        { path: 'incidents', component: () => import('@/pages/IncidentsPage.vue') },
        { path: 'incidents/:incidentId', component: () => import('@/pages/IncidentDetailPage.vue'), props: true },
        { path: 'alerts', component: () => import('@/pages/AlertsPage.vue'), meta: { projectPicker: true } },
        { path: 'members', component: () => import('@/pages/MembersPage.vue') },
        { path: 'audit', component: () => import('@/pages/AuditPage.vue') },
        { path: 'settings', component: () => import('@/pages/SettingsPage.vue') },
        { path: 'admin', component: () => import('@/pages/AdminPage.vue'), meta: { superAdmin: true } },
        { path: 'admin/accounts', component: () => import('@/pages/AdminAccountsPage.vue'), meta: { superAdmin: true } },
        { path: 'admin/branding', component: () => import('@/pages/AdminBrandingPage.vue'), meta: { superAdmin: true } },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});

router.beforeEach(async (to) => {
  // A public status page needs no account, setup or sign-in state.
  if (to.meta.anonymous) return true;
  const auth = useAuth();
  await auth.load();
  if (auth.needsSetup) return to.path === '/setup' ? true : '/setup';
  if (to.path === '/setup') return '/login';
  if (!auth.me && !to.meta.public) return { path: '/login', query: to.fullPath !== '/' ? { next: to.fullPath } : {} };
  if (auth.me && to.path === '/login') return '/';
  if (to.meta.superAdmin && !auth.me?.user.isSuperAdmin) return '/';
  return true;
});
