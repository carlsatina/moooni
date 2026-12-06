# ASP.NET, Java, Python, Go and other backends (OpenTelemetry)

Moooni has its own SDK for Node.js. Every other backend sends through **OpenTelemetry**, the vendor-neutral
instrumentation that exists for almost every language. Moooni receives it over OTLP/HTTP and turns it into:

| You get | From | Shown in |
|---|---|---|
| **Errors**, grouped into issues (stack traces, regressions, alerts) | exceptions recorded on spans, and warning/error logs that carry an exception | Issues |
| **Performance**: requests, p50/p95, throughput, failure rate, traces | traces | Performance, trace view |
| **Logs**, linked to their trace | logs | Logs |
| **Application metrics**: counters, gauges, histograms (rates, percentiles, grouped by any attribute) | metrics | Metrics |

For server and container metrics (CPU, memory, disks) use the [infrastructure agent](agent.md).

## 1. Create a key

Projects → your project → **Ingestion keys** → **New key** → type **Server** (`mk_srv_…`). It can only send data.

## 2. Point OpenTelemetry at Moooni

The same environment variables work in every language's OpenTelemetry SDK:

```sh
OTEL_SERVICE_NAME=checkout-api
OTEL_RESOURCE_ATTRIBUTES=service.version=1.4.0,deployment.environment.name=production
OTEL_EXPORTER_OTLP_ENDPOINT=https://moooni.example.com/api/v1/ingest/otlp
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20mk_srv_…
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_METRICS_EXPORTER=otlp
```

- `OTEL_EXPORTER_OTLP_ENDPOINT` is the base: the SDK adds `/v1/traces`, `/v1/logs` and `/v1/metrics` itself. Use
  HTTP, not gRPC.
- `service.version` becomes the **release**: issues record the first and last release they were seen in, and an issue
  resolved in one release that comes back in a later one is a regression. Use your build or commit.
- `deployment.environment.name` becomes the **environment** (filters and alert rules use it).
- The `%20` in the header is a space (`Bearer mk_srv_…`), as the OpenTelemetry specification requires.

## 3. Instrument your application

### ASP.NET Core (.NET 8 or later)

```sh
dotnet add package OpenTelemetry.Extensions.Hosting
dotnet add package OpenTelemetry.Instrumentation.AspNetCore
dotnet add package OpenTelemetry.Instrumentation.Http
dotnet add package OpenTelemetry.Exporter.OpenTelemetryProtocol
```

`Program.cs`:

```csharp
using OpenTelemetry.Logs;
using OpenTelemetry.Trace;

builder.Services.AddOpenTelemetry()
    .WithTracing(t => t
        .AddAspNetCoreInstrumentation()
        .AddHttpClientInstrumentation()
        .AddOtlpExporter());
builder.Logging.AddOpenTelemetry(o => o.AddOtlpExporter());
```

With the environment variables above, that is all:

- **Unhandled exceptions** are logged by ASP.NET Core (or its exception handler) with the exception attached,
  inside the request's trace, so each becomes an issue linked to the request's trace. When the exception also reaches
  the request span (no `UseExceptionHandler`), the issue event can show the request's method, route and status too;
  the span and the log are counted once.
- **Handled exceptions** become issues when you log them with the exception: `logger.LogError(ex, "Payment failed")`
  (or `LogWarning`, `LogCritical`). Logging without the exception (`LogError("Payment failed")`) makes a log only.
- Inner exceptions are kept (shown as the cause), the full type name is used (`System.InvalidOperationException`)
  even where .NET's log exporter sends the short one, and async state machines, lambdas and local functions show as
  the method you wrote (`CreateAsync`, `Main (lambda)`).
- Database calls show in traces with `Npgsql.OpenTelemetry`, `OpenTelemetry.Instrumentation.SqlClient` or
  `OpenTelemetry.Instrumentation.EntityFrameworkCore` (`.AddNpgsql()`, `.AddSqlClientInstrumentation()`…).

### Java and Kotlin (Spring Boot, Quarkus, plain JVM)

Use the OpenTelemetry Java agent: no code changes.

```sh
curl -LO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/latest/download/opentelemetry-javaagent.jar
# the environment variables from step 2, then:
java -javaagent:./opentelemetry-javaagent.jar -jar app.jar
```

The agent records exceptions on spans and exports Logback / Log4j logs (`log.error("…", ex)` becomes an issue).
`Caused by` chains are kept.

### Python (Django, Flask, FastAPI)

```sh
pip install opentelemetry-distro opentelemetry-exporter-otlp
opentelemetry-bootstrap -a install          # instrumentation for the libraries you use
export OTEL_LOGS_EXPORTER=otlp
export OTEL_PYTHON_LOGGING_AUTO_INSTRUMENTATION_ENABLED=true
# plus the environment variables from step 2
opentelemetry-instrument gunicorn app:app   # or: opentelemetry-instrument python manage.py runserver --noreload
```

Unhandled exceptions are recorded on the request span; `logger.exception("…")` (or `logger.error("…", exc_info=True)`)
becomes an issue too. Chained exceptions (`raise … from e`) are kept, and Python's source lines show in the stack trace.

### Go

Use the OpenTelemetry Go SDK with the `otlptracehttp` and `otlploghttp` exporters and HTTP instrumentation
(`otelhttp`). Go errors have no stack trace of their own; record one when you report the error:

```go
span := trace.SpanFromContext(ctx)
span.RecordError(err, trace.WithStackTrace(true))
span.SetStatus(codes.Error, err.Error())
```

Without `WithStackTrace(true)`, errors are grouped by type and message (numbers, ids and quoted values in the message
are ignored for grouping).

### Anything else

Ruby, PHP, Rust, Elixir and others: use the language's OpenTelemetry SDK with the OTLP/HTTP exporter and the
variables from step 2. Stack traces from Ruby and PHP are parsed too; other formats are grouped by type and message.
Without OpenTelemetry, any language can post JSON to the [ingestion API](../protocol/telemetry-v1.md).

## 4. Check it

1. Make a request that fails (an endpoint that throws), and a successful one.
2. Within a few seconds: **Performance** lists the requests, **Logs** has the application's logs, and **Issues** has
   the exception with its stack trace. Open the issue's event for the request and the link to its trace.
3. Nothing arrives? Look at the application's console for exporter errors. A `401` means a wrong key; a `403` means
   the key may not send that kind of data (use a Server key). Check `OTEL_EXPORTER_OTLP_ENDPOINT` ends in
   `/api/v1/ingest/otlp`, with no `/v1/traces` of your own.

## Metrics

Everything your OpenTelemetry SDK exports as metrics shows up under **Metrics**: the runtime metrics the SDKs and
agents record on their own (for example .NET `http.server.request.duration` and `process.runtime.dotnet.*`, JVM
`jvm.memory.used`, Python `process.cpu.utilization`) and the counters, gauges and histograms you create.

- Pick a metric, then how to read it: gauges as average, minimum, maximum or sum across series; counters as a rate
  per second or the increase per interval; histograms as p50, p90, p95, p99, average or rate. Group by service,
  environment, host or any attribute (up to 10 lines, largest first) and filter on attribute values. The address of
  the page keeps the choice, so a chart can be shared.
- Both temporalities work. Cumulative counters (the SDK default) are turned into increases point by point; a restart
  of the process (new start time, or a smaller value) starts again from zero instead of showing a negative drop.
  Delta temporality (`OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`) works as is.
- Exponential histograms are stored as ordinary bucket histograms (at most 200 buckets).
- **Summary** metrics are not supported: the exporter is told so through partial success, the other metrics of the
  same request are kept. Configure histograms instead (the default in current SDKs).
- Towards the organization's monthly quota, each metric in an export counts as one event (one per 1,000 data points).
  Storage grows with the data points: with the SDK default of one export a minute, a metric with 10 attribute
  combinations stores 10 points a minute. Keep high-cardinality values (user ids, full URLs) out of metric attributes.
- Kept for `RETENTION_METRICS_DAYS` like infrastructure metrics; charts span at most 31 days.

## How errors are made

- A span event named `exception`, or a log record of severity **warning or higher** with `exception.type` or
  `exception.message`, becomes an error. Level: warning, error or fatal, from the log's severity.
- `exception.stacktrace` is parsed for .NET, Java and other JVM languages, Python, Go, JavaScript, Ruby and PHP.
  Frames from frameworks and libraries (System.*, Microsoft.*, java.*, Spring, site-packages, Go's standard library,
  node_modules, gems, vendor…) are marked as not your code; grouping uses your code's frames, so the same bug groups
  together across deploys even when line numbers change.
- The same exception recorded on the span *and* logged during that request (common with ASP.NET Core and Spring)
  counts once.
- Secrets in messages, URLs and attributes are filtered as for every error ([security](../security.md)).

Details: [ADR 0041](../adr/0041-otlp-exceptions-as-errors.md), [telemetry protocol](../protocol/telemetry-v1.md#opentelemetry-otlphttp).
