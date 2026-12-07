# ADR 0051 — Filtering an issue's events by tag

- Status: Accepted
- Date: 2026-12-07

## Context

ADR 0050 added a tag breakdown to the issue page. Seeing that 67 % of events come from Chrome raises the next
question: what do the Safari events look like? The breakdown could not narrow anything.

## Decision

1. `GET /issues/{id}/events` and `GET /issues/{id}/tags` accept `tag=<key>=<value>`, repeatable (at most 5, all must
   match). The key is any key the breakdown returns (`environment`, `release`, `browser`, `os`, `device`, `url`,
   `service`, `host`, `tag:<name>`), split from the value at the first `=`; unknown keys are refused with 400.
2. Each storage engine has **one** SQL expression per key, used both to group the breakdown and to filter, compared on
   the same 200-character prefix the breakdown shows. A value picked from the breakdown therefore matches exactly the
   events it counted (custom tag values as text: strings unquoted, numbers as written, on both engines).
3. The issue page turns tag values into toggles (one value per key; another value of the same key replaces it), kept in
   the URL (`?tag=`). Filters narrow event navigation (newest/older/newer/oldest), the All events list and the tag panel;
   changing them starts again from the newest matching event. The chart, event total, users and sessions stay
   whole-issue (they come from `issue_hourly` and the cached stats) and the page says so next to the filters.

## Consequences

- No new indexes: filters are evaluated over the issue's events (bounded by the issue on both engines), like the
  breakdown. Filtered event paging on an issue with millions of events and a rare value can be slow; the period does not
  bound event navigation.
- A value longer than 200 characters is matched on its first 200 characters.
- Keys containing `=` cannot be filtered on.
