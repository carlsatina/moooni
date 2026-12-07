export type Severity = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
export type Level = 'warning' | 'error' | 'fatal';

export interface NodeMonitorConfig {
  /** Base URL of your Moooni instance. */
  endpoint: string;
  /** Server ingestion key (mk_srv_…). */
  apiKey: string;
  applicationId?: string;
  service?: string;
  environment?: string;
  release?: string;
  /** Host name attached to every event. Default: os.hostname(). */
  hostId?: string;
  /** Capture uncaughtException / unhandledRejection. Default true. */
  captureUnhandled?: boolean;
  /**
   * Keep Node's default behaviour after an uncaught error or unhandled rejection is reported: flush, then exit(1).
   * Default true. Set false only if your app installs its own handlers and decides itself.
   */
  exitOnFatal?: boolean;
  /** Read source lines around in-app frames (better grouping and stack traces). Default true. */
  contextLines?: boolean;
  /** Minimum severity for log() calls to be sent. Default 'INFO'. */
  minLogSeverity?: Severity;
  flushInterval?: number;
  maxBatchSize?: number;
  maxQueueSize?: number;
  /** Errors whose "Type: message" matches are dropped. */
  ignoreErrors?: (string | RegExp)[];
  beforeSend?: (event: OutgoingEvent) => OutgoingEvent | null;
  /**
   * Share of requests / jobs recorded as transactions with spans (0–1). Default 0: performance monitoring off.
   * When a caller already decided (traceparent sampled flag), that decision is followed while tracing is on.
   */
  tracesSampleRate?: number;
  /** Send runtime metrics of this process (CPU, memory, event loop, GC) every `processMetricsInterval`. Default true. */
  processMetrics?: boolean;
  /** Milliseconds between process metric samples. Default 30 000. */
  processMetricsInterval?: number;
  /** Send application metrics created with counter() / histogram() / gauge(). Default true. */
  metrics?: boolean;
  /** Milliseconds between application metric exports. Default 60 000. */
  metricsInterval?: number;
  /** Add W3C traceparent to outgoing fetch / http(s) requests made during a request. Default true. */
  tracePropagation?: boolean;
  debug?: boolean;
}

export interface OutgoingEvent {
  schema_version: 1;
  event_id: string;
  event_type: 'LOG' | 'ERROR' | 'TRANSACTION' | 'METRIC';
  timestamp: string;
  severity?: Severity;
  application_id?: string;
  service?: string;
  environment?: string;
  release?: string;
  host_id?: string;
  request_id?: string;
  trace_id?: string;
  span_id?: string;
  attributes?: Record<string, unknown>;
  data: Record<string, unknown>;
}
