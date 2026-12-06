import { QueryClient } from '@tanstack/vue-query';
import { ApiError, createClient, unwrap } from '@moooni/api-client';
import type { paths } from '@moooni/api-client';

let csrf: string | null = null;
export const setCsrfToken = (t: string | null) => (csrf = t);
export const csrfToken = () => csrf;

export const api = createClient({ csrfToken: () => csrf });
export { unwrap, ApiError };

type Get<P extends keyof paths> = paths[P] extends { get: { responses: { 200: { content: { 'application/json': infer R } } } } } ? R : never;
export type Me = Get<'/api/v1/auth/me'>;
export type Organization = Get<'/api/v1/organizations'>['data'][number];
export type Project = Get<'/api/v1/organizations/{orgId}/projects'>['data'][number];
export type Application = Get<'/api/v1/projects/{projectId}/applications'>['data'][number];
export type ApiKey = Get<'/api/v1/organizations/{orgId}/api-keys'>['data'][number];
export type Member = Get<'/api/v1/organizations/{orgId}/members'>['data'][number];
export type AuditItem = Get<'/api/v1/organizations/{orgId}/audit-logs'>['data'][number];
export type LogItem = Get<'/api/v1/projects/{projectId}/logs'>['data'][number];
export type LogsHistogram = Get<'/api/v1/projects/{projectId}/logs/histogram'>;
export type SystemStatus = Get<'/api/v1/admin/system'>;
export type Overview = Get<'/api/v1/organizations/{orgId}/overview'>;
export type ServerSummary = Get<'/api/v1/projects/{projectId}/servers'>['data'][number];
export type ServerDetail = Get<'/api/v1/projects/{projectId}/servers/{serverId}'>['data'];
export type ContainerInfo = ServerDetail['containerList'][number];
export type OrgRole = Member['role'];
export type ApiKeyType = ApiKey['type'];

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
    },
  },
});

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Something went wrong';
}

export type AnalyticsSummary = Get<'/api/v1/projects/{projectId}/analytics/summary'>;
export type AnalyticsBreakdownRow = Get<'/api/v1/projects/{projectId}/analytics/breakdown/{dimension}'>['data'][number];
export type AnalyticsDimension = paths['/api/v1/projects/{projectId}/analytics/breakdown/{dimension}']['get']['parameters']['path']['dimension'];
export type GoalWithStats = Get<'/api/v1/projects/{projectId}/goals'>['data'][number];
export type SessionRow = Get<'/api/v1/projects/{projectId}/analytics/sessions'>['data'][number];
export type SessionDetail = Get<'/api/v1/projects/{projectId}/analytics/sessions/{sessionId}'>['data'];
export type AnalyticsQuery = NonNullable<paths['/api/v1/projects/{projectId}/analytics/summary']['get']['parameters']['query']>;

export type IssueListItem = Get<'/api/v1/projects/{projectId}/issues'>['data'][number];
export type IssueDetail = Get<'/api/v1/issues/{issueId}'>;
export type ErrorEventItem = Get<'/api/v1/issues/{issueId}/events'>['data'][number];
export type IssueActivityItem = Get<'/api/v1/issues/{issueId}/activity'>['data'][number];
/** Statuses that can be set or filtered on (an issue's own status may also be `merged`). */
export type IssueStatus = Exclude<IssueListItem['status'], 'merged'>;

export type Monitor = Get<'/api/v1/projects/{projectId}/monitors'>['data'][number];
export type MonitorDetail = Get<'/api/v1/projects/{projectId}/monitors/{monitorId}'>['data'];
export type MaintenanceWindow = Get<'/api/v1/projects/{projectId}/maintenance'>['data'][number];
export type AlertRule = Get<'/api/v1/projects/{projectId}/alert-rules'>['data'][number];
export type Channel = Get<'/api/v1/organizations/{orgId}/channels'>['data'][number];
export type IncidentItem = Get<'/api/v1/organizations/{orgId}/incidents'>['data'][number];
export type IncidentDetail = Get<'/api/v1/organizations/{orgId}/incidents/{incidentId}'>['data'];
export type SilenceItem = Get<'/api/v1/organizations/{orgId}/silences'>['data'][number];
export type InAppNotification = Get<'/api/v1/me/notifications'>['data'][number];
export type DashboardList = Get<'/api/v1/organizations/{orgId}/dashboards'>;
export type Dashboard = DashboardList['data'][number];
export type DefaultDashboard = DashboardList['default'];
export type DashboardCard = Dashboard['cards'][number];
