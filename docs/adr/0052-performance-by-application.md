# ADR 0052 — Performance views per application

- Status: Accepted
- Date: 2026-12-07

## Context

A project can hold several applications (a website, two APIs, a worker). The Performance page could only be filtered
by range, environment and kind (frontend = `pageload` / `navigation` transactions, backend = everything else), so it
added every application of the project together: the same route name in two APIs became one row with blended
percentiles. Raw transactions already carry `application_id` (from the ingest key, NULL when the key is not tied to an
application), but the hourly rollup used for ranges past 48 hours (ADR 0016) did not.

## Decision

1. `PerfQuery` gains `applicationId` (an id, or `null` for "no application"). The performance endpoints (overview,
   transactions, transaction, vitals) accept `application=<uuid>|none`. An id from another project matches nothing.
2. The transactions list and the Web Vitals table group by name, op **and application**: the same name in two
   applications is two rows. Rows carry `applicationId` and `applicationName`.
3. `transactions_1h` keeps `application_id` in its key, on both engines. "No application" is stored as the nil UUID
   (key columns cannot be NULL); raw rows keep NULL.
   - PostgreSQL migration `0014_transactions_1h_application`: add the column, widen the primary key, and recompute
     every hour that still has raw rows.
   - ClickHouse migration `0008_transactions_1h_application`: append the column to the sorting key (allowed only when
     the column is added in the same ALTER), delete the hours that still have raw rows (`mutations_sync = 2`), and
     recompute them. A ReplacingMergeTree cannot drop a key that is no longer produced, so without the delete the
     old "no application" rows would be counted again next to the split ones.
4. UI: an application select (All applications / each application / No application) next to Backend/Frontend, shown
   once the project has applications and kept in the URL (`?app=`). It resets when the project changes. With "All
   applications" each row shows its application. A row's detail page keeps that application.

## Consequences

- Hours older than the raw retention (`RETENTION_TRACES_DAYS`, 7 by default) at upgrade time cannot be split: they
  count as "no application" until they expire from the rollup (90 days).
- Applications are only as precise as the keys: data sent with a project key not tied to an application is "No
  application". Splitting by the SDK's `service` name is not part of this change (the trace waterfall already shows it).
- The rollup has one more key column; its size grows only for projects that really send from several applications.
- The Node.js runtime tab is per `service` and ignores the application filter.
