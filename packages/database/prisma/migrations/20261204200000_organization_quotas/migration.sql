-- Organization quotas and suspension (ADR 0026)
ALTER TABLE "organizations" ADD COLUMN "monthly_event_quota" BIGINT,
ADD COLUMN "suspended_at" TIMESTAMPTZ(3),
ADD COLUMN "suspended_reason" TEXT;
