export type Severity = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
export type Props = Record<string, string | number | boolean | null | undefined>;

export interface MonitorConfig {
  /** Base URL of your Moooni instance, e.g. https://monitor.example.com */
  endpoint: string;
  /** Public browser ingestion key (mk_pub_…). Write-only. */
  apiKey: string;
  /** Informational only — the server derives the project from the key. */
  projectId?: string;
  /** Application (website) id from the Moooni project page. */
  applicationId?: string;
  environment?: string;
  release?: string;
  /** Logical service name attached to every event. */
  service?: string;
  features?: {
    /** Automatic page views, including SPA route changes. Default true. */
    pageViews?: boolean;
    /** Custom events via track(). Default true. */
    analytics?: boolean;
    /** Cookie-free session id (sessionStorage, 30 min inactivity). Default true. */
    sessions?: boolean;
    /** Uncaught errors and unhandled promise rejections. Default true. */
    errors?: boolean;
    /** Report fetch/XHR responses with status ≥ 500 (and network failures) as errors. Default true. */
    httpErrors?: boolean;
    /** Failed <script>, <link>, <img> loads. Default true. */
    resourceErrors?: boolean;
    /** Record clicks, navigation, requests and console warnings as breadcrumbs. Default true. */
    breadcrumbs?: boolean;
  };
  /** Errors whose message matches are not reported (e.g. browser-extension noise). */
  ignoreErrors?: (string | RegExp)[];
  /** Milliseconds between automatic flushes. Default 5000. */
  flushInterval?: number;
  /** Flush as soon as this many events are queued. Default 20. */
  maxBatchSize?: number;
  /** Hard cap on queued events; oldest are dropped beyond it. Default 500. */
  maxQueueSize?: number;
  /** 0..1 fraction of sessions that send analytics. Default 1. */
  sampleRate?: number;
  /** Client-side rate limit across all events. Default 300/min. */
  maxEventsPerMinute?: number;
  /** Do not send analytics when the browser sends Do-Not-Track. Default false. */
  respectDoNotTrack?: boolean;
  /** Page paths that never produce page views (prefix strings or regular expressions). */
  excludePaths?: (string | RegExp)[];
  /** Use location.hash as the route (hash-based routers). Default false. */
  hashRouting?: boolean;
  /**
   * Share of page loads / navigations recorded as performance transactions (0–1). Default 0: off.
   * Includes Web Vitals, resource timings and request spans.
   */
  tracesSampleRate?: number;
  /**
   * Backends that receive a W3C traceparent header so their traces join the page's trace (string prefixes or
   * regular expressions). Same-origin requests always do. Cross-origin backends must allow the header in CORS.
   */
  tracePropagationTargets?: (string | RegExp)[];
  /** Transaction name for a path, e.g. (p) => p.replace(/\/\d+/g, '/:id'). The server also folds ids. */
  routeName?: (path: string) => string;
  /** Last chance to modify or drop (return null) an event. */
  beforeSend?: (event: OutgoingEvent) => OutgoingEvent | null;
  /** Log SDK problems to the console. Default false. */
  debug?: boolean;
}

/** Wire format (see docs/protocol/telemetry-v1.md). */
export interface OutgoingEvent {
  schema_version: 1;
  event_id: string;
  event_type: 'PAGE_VIEW' | 'CUSTOM_EVENT' | 'LOG' | 'ERROR' | 'TRANSACTION';
  trace_id?: string;
  span_id?: string;
  timestamp: string;
  severity?: Severity;
  application_id?: string;
  service?: string;
  environment?: string;
  release?: string;
  session_id?: string;
  attributes?: Record<string, unknown>;
  data: Record<string, unknown>;
}
