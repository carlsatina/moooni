# ADR 0041 — OpenTelemetry exceptions become errors

- Status: Accepted
- Date: 2026-12-06
- Supersedes the "span events are not stored" consequence of ADR 0025 for exception events.

## Context

Moooni's only backend SDK is for Node.js. Every other stack (ASP.NET, Java, Python, Go, Ruby, PHP…) can already send
logs and traces through OpenTelemetry (ADR 0025), but errors did not reach **Issues**: OpenTelemetry records an
exception as a span event named `exception` (or as `exception.*` attributes on a log record), and Moooni dropped span
events. Writing an SDK per language is a lot of code to maintain; OpenTelemetry instrumentation already exists for all
of them.

## Decision

1. **Sources.** The OTLP receiver turns into an ERROR event (in addition to the transaction or log it already makes):
   - every span event named `exception` with `exception.type` or `exception.message` (semantic conventions);
   - every log record of severity WARN or higher with those attributes (for example `ILogger.LogError(ex, …)` in .NET,
     `logger.exception(…)` in Python, a Logback/Log4j appender in Java). Level: WARN → warning, ERROR → error,
     FATAL → fatal. Log records below WARN stay logs only.
2. **Exception data.** `exception.type` and `exception.message` name the outermost exception. `exception.stacktrace`
   (one string, in the runtime's own format) is parsed into frames, oldest call first, for .NET, Java and other JVM
   languages, Python, Go, JavaScript (V8), Ruby and PHP, with an `in_app` guess (framework and library frames are not
   the application's). Chained exceptions (.NET inner exceptions, Java `Caused by`, Python's chained tracebacks) become
   further exceptions, at most 5. When the attribute has a short type name and the text the full one ending in it
   (.NET's log exporter: `InvalidOperationException` vs `System.InvalidOperationException` on the span), the full name
   is used, so both signals group into one issue. Text that is not recognised gives no frames: the error is then grouped by type and
   message, as before. Grouping, scrubbing and alerting are the same as for SDK errors.
3. **Context.** Service, release, environment and host come from the resource as for logs and traces; the trace and
   span ids link the error to its trace; for a span event, the HTTP method, route, URL and status of the segment's entry
   span become the error's `request`. `mechanism.type` is `otel.span_event` or `otel.log` (`handled` from
   `exception.escaped` when present).
4. **One occurrence, two signals.** Instrumentation often records an exception on the span *and* the framework logs
   it (ASP.NET Core's exception handler, Spring). With a trace context the ERROR id is derived from the trace id, span id
   and the exception's (normalized) type and message only, so both get the same id. Their timestamps differ by a few milliseconds and the error stores'
   unique key includes the timestamp (partitioning), so the issue store also treats an event id already stored within a
   day under another timestamp as a duplicate. That check runs after the issue rows are locked, so concurrent batches
   with the same occurrence are serialized. Exact retries are still handled by the unique index (and ClickHouse still
   gets rows a failed insert missed). Without a trace context the id also covers the log record's time and content.
5. Derived ERROR events count against quotas like any event, but they are not OTLP items of their own: a rejected one
   does not count as a rejected span or log record in `partial_success`.

## Consequences

- Any stack with OpenTelemetry gets Issues (grouping, regressions, alerts) without a Moooni SDK. A guide explains the
  setup for ASP.NET Core, Java, Python and Go.
- Two different exceptions with the same type and message recorded on the same span count once.
- When an exception arrives through both signals, the copy stored first wins: if that is the log record, the issue
  event has no request details (method, route, status); the trace link shows them. Tested with a real ASP.NET Core 9 app
  (OpenTelemetry .NET 1.12): with `UseExceptionHandler` only the log carries the exception; without it both do.
- Stack trace parsing is heuristic: unusual formats (custom `ToString()`, obfuscated or very old runtimes) fall back to
  grouping by type and message. No source context lines except Python's, and no source maps for OTLP JavaScript.
- Span events other than exceptions, span links and OpenTelemetry metrics are still not stored.
