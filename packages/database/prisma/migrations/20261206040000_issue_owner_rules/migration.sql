-- CreateTable
CREATE TABLE "issue_owner_rules" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "match_on" TEXT NOT NULL,
    "pattern" TEXT NOT NULL,
    "assignee_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issue_owner_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "issue_owner_rules_project_id_position_idx" ON "issue_owner_rules"("project_id", "position");

-- AddForeignKey
ALTER TABLE "issue_owner_rules" ADD CONSTRAINT "issue_owner_rules_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_owner_rules" ADD CONSTRAINT "issue_owner_rules_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

