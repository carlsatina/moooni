-- Billing hook deliveries (ADR 0032)
-- CreateTable
CREATE TABLE "billing_reports" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "period" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "billing_reports_status_next_attempt_at_idx" ON "billing_reports"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "billing_reports_organization_id_period_key" ON "billing_reports"("organization_id", "period");

-- AddForeignKey
ALTER TABLE "billing_reports" ADD CONSTRAINT "billing_reports_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

