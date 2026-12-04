# ADR 0020 — Incident correlation timeline

- Status: Accepted
- Date: 2026-12-04

## Context

PLAN §5 asks for a rule-based correlation view: given an incident, show what else happened in the same project around
it, labeled "correlated, not causal". Telemetry lives in several stores (logs, issues, traces, metrics, uptime) on
either engine (ADR 0019), so the feature must work through the store interfaces only.

## Decision

- `GET /organizations/:orgId/incidents/:incidentId/correlation?beforeMin=30&afterMin=15` computes the timeline on
  request (`apps/api/src/services/correlation.ts`); nothing is precomputed or stored.
- **Window**: `openedAt − beforeMin` to `(resolvedAt ?? now) + afterMin`, capped at now. **Baseline**: the period of the
  same length just before the window.
- **Scope**: the incident's project; alert dedup keys (`host:…`, `container:…`, `monitor:…`, `issue:…`) mark items
  as "alert target" (`inScope`) but do not filter other signals out.
- **Rules** (each item carries its `reason`):
  - incident history: opened, alerts fired/resolved, status, escalation, resolved;
  - uptime: outages of the project's monitors starting/ending in the window (≤ 50 monitors);
  - errors: issues first seen in the window, and issues named by alerts;
  - logs: the first histogram bucket of ERROR+ logs at ≥ 3× the baseline rate (and ≥ 5 logs); the latest error log
    on an alerting host;
  - performance: the first bucket whose p95 is ≥ 1.5× the baseline p95 (and ≥ 50 ms above it); the first bucket with
    ≥ 5 % failed requests and ≥ 2× the baseline rate;
  - infrastructure: the first sample ≥ 90 % CPU, memory or disk on alerting hosts and the project's most recently
    seen servers (≤ 10 hosts).
- Summary figures (error logs, new issues, p95, failure rate, each with the baseline) accompany the items.

## Consequences

- Simple, explainable rules; no learning or statistics beyond a baseline ratio. False positives are visible as such
  ("why is this here?").
- Cost per request: a bounded number of store queries (2 + monitors + hosts); fine for an incident page, not for bulk.
- Not yet: deployments/releases as a signal (no release store), service-level scoping, container metrics.
