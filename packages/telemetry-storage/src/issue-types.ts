import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { TenantScope } from './types.ts';

export const ISSUE_STATUSES = ['unresolved', 'resolved', 'ignored'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

/** An error occurrence after grouping (and symbolication), ready to store. */
export interface GroupedErrorEvent {
  event: NormalizedEvent;
  fingerprint: string;
  title: string;
  culprit: string | null;
  exceptionType: string;
  level: string;
  grouping: string;
  userId: string | null;
}

export interface Issue {
  id: string;
  projectId: string;
  fingerprint: string;
  title: string;
  culprit: string | null;
  exceptionType: string;
  level: string;
  status: IssueStatus;
  grouping: string;
  firstSeen: string;
  lastSeen: string;
  timesSeen: number;
  firstRelease: string | null;
  lastRelease: string | null;
  environments: string[];
  resolvedAt: string | null;
  regressedAt: string | null;
  assigneeId: string | null;
}

export interface IssueListQuery extends TenantScope {
  status?: IssueStatus;
  environment?: string;
  assigneeId?: string | null;
  search?: string;
  /** Only issues seen at or after this time. */
  since?: Date;
  sort: 'last_seen' | 'first_seen' | 'events';
  cursor?: string;
  limit: number;
}

export interface ErrorEventRecord {
  eventId: string;
  issueId: string;
  ts: string;
  level: string;
  applicationId: string | null;
  environment: string | null;
  release: string | null;
  service: string | null;
  hostId: string | null;
  sessionId: string | null;
  requestId: string | null;
  traceId: string | null;
  spanId: string | null;
  userId: string | null;
  title: string;
  data: Record<string, unknown>;
  attributes: Record<string, unknown>;
}

export interface IssueActivity {
  id: string;
  ts: string;
  userId: string | null;
  kind: 'first_seen' | 'regressed' | 'status' | 'assigned' | 'comment';
  data: Record<string, unknown>;
}

export interface SessionError {
  eventId: string;
  issueId: string;
  ts: string;
  title: string;
  level: string;
}

export interface IssueStore {
  /** Idempotent: re-recording an already stored event changes nothing. Returns events newly stored. */
  record(events: GroupedErrorEvent[]): Promise<{ stored: number; newIssues: string[]; regressed: string[] }>;
  list(q: IssueListQuery): Promise<{ items: (Issue & { hourly: number[] })[]; nextCursor: string | null }>;
  get(scope: TenantScope, issueId: string): Promise<Issue | null>;
  /** Looks an issue up by id alone (for routes addressed by issue id); callers must then authorize its project. */
  findProject(issueId: string): Promise<{ organizationId: string; projectId: string } | null>;
  stats(scope: TenantScope, issueId: string, from: Date): Promise<{ series: { ts: string; count: number }[]; users: number; sessions: number; releases: { release: string; count: number }[]; environments: { environment: string; count: number }[] }>;
  events(scope: TenantScope, issueId: string, cursor: string | undefined, limit: number): Promise<{ items: ErrorEventRecord[]; nextCursor: string | null }>;
  event(scope: TenantScope, issueId: string, eventId: string): Promise<ErrorEventRecord | null>;
  update(
    scope: TenantScope,
    issueId: string,
    actorId: string | null,
    patch: { status?: IssueStatus; assigneeId?: string | null },
  ): Promise<Issue | null>;
  comment(scope: TenantScope, issueId: string, actorId: string, text: string): Promise<IssueActivity>;
  activity(scope: TenantScope, issueId: string): Promise<IssueActivity[]>;
  /** Error events of one analytics session (browser SDK session id) in [from, to), oldest first, at most 100. */
  sessionErrors(scope: TenantScope, sessionId: string, from: Date, to: Date): Promise<SessionError[]>;
  /** The sessions this issue happened in, most recent first, with the last time it happened in each. */
  issueSessions(scope: TenantScope, issueId: string, limit: number): Promise<{ sessionId: string; lastTs: Date }[]>;
  /** Errors in the range for the org overview / correlation (count per project). */
  countSince(organizationId: string, since: Date): Promise<number>;
  /** Alerting: unresolved issues first seen (or regressed) since `since`, in the given projects. */
  newOrRegressed(projectIds: string[], since: Date, includeRegressions: boolean): Promise<{ id: string; projectId: string; title: string; level: string; regressed: boolean }[]>;
  /** Alerting: current status of issues (missing ids were deleted). */
  statuses(issueIds: string[]): Promise<Map<string, string>>;
  /** Alerting: error events per project in [from, to). */
  errorCounts(projectIds: string[], from: Date, to: Date): Promise<Map<string, number>>;
}
