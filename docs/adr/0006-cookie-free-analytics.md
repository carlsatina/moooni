# 0006 — Cookie-free analytics via daily-salted visitor hash
Status: Accepted (2026-12-03)

**Decision.** `visitor_hash = SHA-256(daily_salt ‖ website_id ‖ ip ‖ user_agent)`. Salt rotates every UTC day and old salts are destroyed. IP is used only for hashing and local GeoIP lookup, never stored (optionally truncated if an org opts in).
**Consequences.** No cross-site or cross-day tracking; returning-visitor metrics beyond 1 day are not available in cookie-free mode. Unique visitors are shown as estimates.
