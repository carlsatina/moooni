-- White-label branding images (ADR 0031)
-- CreateTable
CREATE TABLE "branding_assets" (
    "kind" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "sha256" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "branding_assets_pkey" PRIMARY KEY ("kind")
);

