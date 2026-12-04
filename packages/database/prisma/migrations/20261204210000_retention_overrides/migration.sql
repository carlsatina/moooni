-- Per-organization and per-project retention overrides (ADR 0027)
ALTER TABLE "organizations" ADD COLUMN "retention_days" JSONB NOT NULL DEFAULT '{}';

ALTER TABLE "projects" ADD COLUMN "retention_days" JSONB NOT NULL DEFAULT '{}';
