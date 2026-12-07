# Sending data: SDKs and integrations

| Source | Package / endpoint | Key type | Guide |
|---|---|---|---|
| Websites (analytics, errors, logs, Web Vitals, traces) | `@moooni/browser` or a script tag | Browser (`mk_pub_…`, allowed origins) | [add it to your web app](web-app-integration.md), [browser SDK](../../packages/sdk-browser/README.md), [website analytics](website-analytics.md) |
| Node.js services (errors, logs, request context, traces, runtime and application metrics) | `@moooni/node` | Server (`mk_srv_…`) | [Node SDK](../../packages/sdk-node/README.md) |
| Source maps from CI | `@moooni/cli` | Admin API (`mk_adm_…`) | [source maps](source-maps.md), [CLI](../../packages/cli/README.md) |
| Servers and containers | `moooni-agent` | Agent (`mk_agt_…`) | [agent](agent.md) |
| ASP.NET, Java, Python, Go, Ruby, PHP… — anything with OpenTelemetry (errors, logs, traces, metrics) | OTLP/HTTP at `/api/v1/ingest/otlp` | Server | [OpenTelemetry guide](opentelemetry.md), [protocol: OTLP](../protocol/telemetry-v1.md#opentelemetry-otlphttp) |
| Anything else | `POST /api/v1/ingest/*` JSON | Server | [telemetry protocol](../protocol/telemetry-v1.md) |

Ingestion keys are created per project: Projects → your project → **Ingestion keys** → **New key** (management keys for the CLI: Settings → Management API keys). Ingestion keys can only send data; they cannot read anything.
Browser keys are public by nature: restrict them to your sites' origins and give them a rate limit.

One project can hold several applications (a website, an API, a worker). Create each one under the project's
**Applications** and give it its own key tied to that application: the Performance page can then show each application
separately (**All applications** lists the same route of two APIs as two rows). Data sent with a key that is not tied
to an application appears under **No application**.

Every SDK batches, compresses, retries with backoff (honouring `Retry-After`) and never throws into your application.
Send `release` (for example the git commit) so errors are grouped per release, source maps resolve and regressions
are detected.
