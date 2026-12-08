CREATE TABLE "SupportCategory" (
  "id" UUID PRIMARY KEY, "key" VARCHAR(80) NOT NULL UNIQUE,
  "queueId" UUID NOT NULL REFERENCES "SupportQueue"("id") ON DELETE RESTRICT,
  "name" VARCHAR(80) NOT NULL, "description" VARCHAR(2000),
  "translations" JSONB NOT NULL DEFAULT '[]', "enabled" BOOLEAN NOT NULL DEFAULT true,
  "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0),
  "archivedAt" TIMESTAMPTZ(3), "revision" INTEGER NOT NULL DEFAULT 1 CHECK ("revision" > 0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "SupportCategory_id_queueId_key" UNIQUE ("id", "queueId")
);
CREATE INDEX "SupportCategory_queueId_enabled_position_id_idx" ON "SupportCategory"("queueId", "enabled", "position", "id");
CREATE TABLE "ModerationReason" (
  "id" UUID PRIMARY KEY, "key" VARCHAR(80) NOT NULL UNIQUE,
  "name" VARCHAR(80) NOT NULL, "description" VARCHAR(2000),
  "translations" JSONB NOT NULL DEFAULT '[]', "enabled" BOOLEAN NOT NULL DEFAULT true,
  "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0),
  "archivedAt" TIMESTAMPTZ(3), "revision" INTEGER NOT NULL DEFAULT 1 CHECK ("revision" > 0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);
CREATE INDEX "ModerationReason_enabled_position_id_idx" ON "ModerationReason"("enabled", "position", "id");
CREATE TABLE "ModerationReasonTarget" (
  "reasonId" UUID NOT NULL REFERENCES "ModerationReason"("id") ON DELETE CASCADE,
  "kind" VARCHAR(20) NOT NULL CHECK ("kind" IN ('ACCOUNT','WORKSPACE','BEHAVIOR','TASK','NOTE','MESSAGE')),
  PRIMARY KEY ("reasonId", "kind")
);
ALTER TABLE "SupportTicket" ADD COLUMN "categoryId" UUID,
  ADD CONSTRAINT "SupportTicket_categoryId_queueId_fkey" FOREIGN KEY ("categoryId")
    REFERENCES "SupportCategory"("id") ON DELETE RESTRICT;
ALTER TABLE "ModerationCase" ADD COLUMN "reasonId" UUID,
  ADD CONSTRAINT "ModerationCase_reasonId_sourceKind_fkey" FOREIGN KEY ("reasonId", "sourceKind")
    REFERENCES "ModerationReasonTarget"("reasonId", "kind") ON DELETE RESTRICT;
-- Historical strings stay untouched; there is no heuristic backfill.
