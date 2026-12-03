-- CreateTable
CREATE TABLE "servers" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "host_id" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "environment" TEXT,
    "os" TEXT,
    "platform" TEXT,
    "platform_version" TEXT,
    "kernel" TEXT,
    "arch" TEXT,
    "cpu_model" TEXT,
    "cores" INTEGER,
    "mem_total" BIGINT,
    "boot_time" TIMESTAMPTZ(3),
    "virtualization" TEXT,
    "agent_version" TEXT,
    "interval_sec" INTEGER,
    "heartbeat_sec" INTEGER,
    "docker_enabled" BOOLEAN NOT NULL DEFAULT false,
    "docker_available" BOOLEAN NOT NULL DEFAULT false,
    "buffer" JSONB,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_heartbeat_at" TIMESTAMPTZ(3),

    CONSTRAINT "servers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "containers" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "host_id" TEXT NOT NULL,
    "container_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "compose_project" TEXT,
    "compose_service" TEXT,
    "state" TEXT NOT NULL,
    "health" TEXT,
    "restarts" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMPTZ(3),
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "containers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "servers_organization_id_idx" ON "servers"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "servers_project_id_host_id_key" ON "servers"("project_id", "host_id");

-- CreateIndex
CREATE INDEX "containers_project_id_host_id_last_seen_at_idx" ON "containers"("project_id", "host_id", "last_seen_at");

-- CreateIndex
CREATE UNIQUE INDEX "containers_project_id_host_id_container_id_key" ON "containers"("project_id", "host_id", "container_id");

-- AddForeignKey
ALTER TABLE "servers" ADD CONSTRAINT "servers_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "containers" ADD CONSTRAINT "containers_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
