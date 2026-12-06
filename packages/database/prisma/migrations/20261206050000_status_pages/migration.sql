-- CreateTable
CREATE TABLE "status_pages" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "components" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "status_pages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "status_notices" (
    "id" UUID NOT NULL,
    "status_page_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "impact" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "monitor_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "status_notices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "status_notice_updates" (
    "id" UUID NOT NULL,
    "notice_id" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "status_notice_updates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "status_pages_project_id_key" ON "status_pages"("project_id");

-- CreateIndex
CREATE UNIQUE INDEX "status_pages_slug_key" ON "status_pages"("slug");

-- CreateIndex
CREATE INDEX "status_notices_status_page_id_created_at_idx" ON "status_notices"("status_page_id", "created_at");

-- CreateIndex
CREATE INDEX "status_notice_updates_notice_id_created_at_idx" ON "status_notice_updates"("notice_id", "created_at");

-- AddForeignKey
ALTER TABLE "status_pages" ADD CONSTRAINT "status_pages_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "status_notices" ADD CONSTRAINT "status_notices_status_page_id_fkey" FOREIGN KEY ("status_page_id") REFERENCES "status_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "status_notice_updates" ADD CONSTRAINT "status_notice_updates_notice_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "status_notices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

