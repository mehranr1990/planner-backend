ALTER TABLE "CaptureItem" ADD COLUMN "voiceDetachedAt" TIMESTAMPTZ(3);
ALTER TABLE "CaptureItem" DROP CONSTRAINT "CaptureItem_values";
ALTER TABLE "CaptureItem" ADD CONSTRAINT "CaptureItem_values" CHECK (
  revision>0 AND type IN ('TASK','NOTE','EXPENSE','HABIT_LOG','JOURNAL','VOICE_MEMO','DRAFT')
  AND state IN ('INBOX','TRIAGED','ARCHIVED','SNOOZED','DROPPED')
  AND char_length(text)<=50000 AND octet_length(text)<=100000
  AND ((type='VOICE_MEMO' AND ("voiceFileId" IS NOT NULL OR "voiceDetachedAt" IS NOT NULL))
    OR (type<>'VOICE_MEMO' AND char_length(btrim(text))>0))
);
CREATE TABLE "CaptureVoiceCleanup" (
  "id" UUID PRIMARY KEY, "spaceId" UUID NOT NULL, "captureId" UUID NOT NULL, "fileId" UUID NOT NULL,
  "state" VARCHAR(16) NOT NULL DEFAULT 'PENDING' CHECK ("state" IN ('PENDING','RUNNING','COMPLETED','FAILED')),
  "attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("attempts" BETWEEN 0 AND 5),
  "nextAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(), "leaseUntil" TIMESTAMPTZ(3),
  "failureCode" VARCHAR(40), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(), "completedAt" TIMESTAMPTZ(3),
  CONSTRAINT "CaptureVoiceCleanup_spaceId_captureId_fileId_key" UNIQUE ("spaceId","captureId","fileId"),
  CONSTRAINT "CaptureVoiceCleanup_capture_fk" FOREIGN KEY ("spaceId","captureId") REFERENCES "CaptureItem"("spaceId","id") ON DELETE CASCADE,
  CONSTRAINT "CaptureVoiceCleanup_file_fk" FOREIGN KEY ("spaceId","fileId") REFERENCES "StoredFile"("spaceId","id") ON DELETE CASCADE
);
CREATE INDEX "CaptureVoiceCleanup_state_nextAt_id_idx" ON "CaptureVoiceCleanup"("state","nextAt","id");
