# Moooni documentation

**Run it**
- [Self-hosting (lightweight profile, Dokploy)](guides/self-hosting.md): one container plus PostgreSQL, for small installations.
- [Deploy on Dokploy](guides/dokploy.md): one container using the PostgreSQL and Redis your Dokploy server already runs.
- [Production deployment](guides/production.md): Traefik, ClickHouse, Redis, replicated ingestion and workers.
- [Production checklist](guides/production-checklist.md): before people depend on it.
- [Configuration reference](guides/configuration.md): every setting.
- [Operations runbook](guides/operations.md): health, common situations, account recovery, capacity.
- [Backup and restore](guides/backup-restore.md), [upgrading](guides/upgrading.md).

**Send data**
- [Add Moooni to your web app](guides/web-app-integration.md): step by step, with Vue, React, Next.js, Nuxt and Angular.
- [SDKs and integrations](guides/sdks.md): browser, Node.js, OpenTelemetry, CLI.
- [Other backends with OpenTelemetry](guides/opentelemetry.md): ASP.NET Core, Java, Python, Go: errors, logs, traces and metrics.
- [Working with issues](guides/issues.md): resolve, resolve in next release, ignore until, merge, owners.
- [Public status pages](guides/status-pages.md): show your users which services work, with notices and maintenance.
- [Infrastructure agent](guides/agent.md), [website analytics](guides/website-analytics.md),
  [source maps](guides/source-maps.md).
- [Telemetry protocol](protocol/telemetry-v1.md): ingestion endpoints, event format, status codes.

**Build on it**
- [REST API](guides/api.md) and [`openapi.json`](openapi.json).
- [Security model](security.md).
- [Releasing](guides/releasing.md).

**This documentation as a website:** `pnpm --filter @moooni/site dev` ([ADR 0034](adr/0034-project-website.md)).

**Design**
- [Plan and architecture](PLAN.md), [decisions (ADRs)](adr/README.md), [progress](PROGRESS.md).
