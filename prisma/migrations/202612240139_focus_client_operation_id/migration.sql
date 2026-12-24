-- P11: durable duplicate protection for client-queued Focus time entries. Additive and nullable; no data is rewritten.
-- The identity is written only on revision 1 of an entry, so edits and VOID (the deletion model) never release it.
-- PostgreSQL treats NULLs as distinct, so existing rows and clients that omit the field are unaffected.
ALTER TABLE "TimeEntry" ADD COLUMN "clientOperationId" VARCHAR(128);
ALTER TABLE "TimeEntry" ADD CONSTRAINT "TimeEntry_clientOperationId_format" CHECK ("clientOperationId" IS NULL OR "clientOperationId" ~ '^[A-Za-z0-9._:-]{8,128}$');
CREATE UNIQUE INDEX "TimeEntry_spaceId_clientOperationId_key" ON "TimeEntry" ("spaceId", "clientOperationId");
