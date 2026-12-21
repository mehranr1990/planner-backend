-- BE-07: durable short-window delete. An accepted ordinary Project/Team file delete keeps the
-- DELETED row (all downloads already denied) with a server Undo deadline; bytes are purged by the
-- worker only after the deadline. Additive; existing rows keep NULL (immediate purge semantics).
ALTER TABLE "StoredFile" ADD COLUMN "undoUntil" TIMESTAMPTZ(3);
CREATE INDEX "StoredFile_undoUntil_pending_idx" ON "StoredFile" ("undoUntil") WHERE "undoUntil" IS NOT NULL AND "purgedAt" IS NULL;
