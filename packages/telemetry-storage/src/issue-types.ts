import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { TenantScope } from './types.ts';

export const ISSUE_STATUSES = ['unresolved', 'resolved', 'ignored'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
/** Stored statuses: the settable ones, plus `merged` (folded into another issue, ADR 0043). */
export type StoredIssueStatus = IssueStatus | 'merged';

/** Status changes with their options (ADR 0043). */
export interface IssueStatusPatch {
  status?: IssueStatus;
  assigneeId?: string | null;
  /** With `resolved`: reopen only when the error happens in a release it was not seen in before (these). */
  resolvedReleases?: string[];
  /** With `ignored`: reopen when it happens after this time. */
  ignoreUntil?: Date;
  /** With `ignored`: reopen after this many more events. */
  ignoreForEvents?: number;
  /** Why the assignee changed (an ownership rule), recorded in the activity. */
  reason?: string;
}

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
  status: StoredIssueStatus;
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
  /** Resolved in the next release: reopens only for a release not in this list (null: any new event reopens it). */
  resolvedReleases: string[] | null;
  /** Ignored until it happens after this time. */
  ignoreUntil: string | null;
  /** Ignored until `timesSeen` reaches this. */
  ignoreUntilTimesSeen: number | null;
  /** Merged into this issue (status `merged`). */
  mergedInto: string | null;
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
  kind: 'first_seen' | 'regressed' | 'unignored' | 'status' | 'assigned' | 'comment' | 'merged';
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
  record(events: GroupedErrorEvent[]): Promise<{ stored: number; newIssues: string[]; regressed: string[]; issueIds: Map<string, string> }>;
  list(q: IssueListQuery): Promise<{ items: (Issue & { hourly: number[] })[]; nextCursor: string | null }>;
  /** Environments the project's issues were seen in, sorted, at most 100. */
  environments(scope: TenantScope): Promise<string[]>;
  get(scope: TenantScope, issueId: string): Promise<Issue | null>;
  /** Looks an issue up by id alone (for routes addressed by issue id); callers must then authorize its project. */
  findProject(issueId: string): Promise<{ organizationId: string; projectId: string } | null>;
  /** Hourly series, distinct users and sessions, top releases and environments, all since `from`. */
  stats(scope: TenantScope, issueId: string, from: Date): Promise<{ series: { ts: string; count: number }[]; users: number; sessions: number; releases: { release: string; count: number }[]; environments: { environment: string; count: number }[] }>;
  events(scope: TenantScope, issueId: string, cursor: string | undefined, limit: number): Promise<{ items: ErrorEventRecord[]; nextCursor: string | null }>;
  event(scope: TenantScope, issueId: string, eventId: string): Promise<ErrorEventRecord | null>;
  update(scope: TenantScope, issueId: string, actorId: string | null, patch: IssueStatusPatch): Promise<Issue | null>;
  /**
   * Folds `sourceIds` into `targetId` (same project): counters and hourly counts move, occurrences stay and are read
   * with the target, new occurrences go to the target. Returns the target, or null when an id is not in the project.
   */
  merge(scope: TenantScope, targetId: string, sourceIds: string[], actorId: string | null): Promise<Issue | null>;
  /** Distinct releases the issue (with merged issues) was seen in, at most 1,000. */
  releasesOf(scope: TenantScope, issueId: string): Promise<string[]>;
  comment(scope: TenantScope, issueId: string, actorId: string, text: string): Promise<IssueActivity>;
  activity(scope: TenantScope, issueId: string): Promise<IssueActivity[]>;
  /** Error events of one analytics session (browser SDK session id) in [from, to), oldest first, at most 100. */
  sessionErrors(scope: TenantScope, sessionId: string, from: Date, to: Date): Promise<SessionError[]>;
  /** The sessions this issue happened in since `from`, most recent first, with the last time it happened in each. */
  issueSessions(scope: TenantScope, issueId: string, limit: number, from: Date): Promise<{ sessionId: string; lastTs: Date }[]>;
  /** Errors in the range for the org overview / correlation (count per project). */
  countSince(organizationId: string, since: Date): Promise<number>;
  /** Alerting: unresolved issues first seen (or regressed) since `since`, in the given projects. */
  newOrRegressed(projectIds: string[], since: Date, includeRegressions: boolean): Promise<{ id: string; projectId: string; title: string; level: string; regressed: boolean }[]>;
  /** Alerting: current status of issues (missing ids were deleted). */
  statuses(issueIds: string[]): Promise<Map<string, string>>;
  /** Alerting: error events per project in [from, to). */
  errorCounts(projectIds: string[], from: Date, to: Date): Promise<Map<string, number>>;
}
