-- Owner-authorized B03-B06: additive nullable fields and history. No row rewrites.
ALTER TABLE "Task" ADD COLUMN energy VARCHAR(6), ADD COLUMN context VARCHAR(10);
ALTER TABLE "Task" ADD CONSTRAINT "Task_personal_metadata" CHECK ((energy IS NULL OR energy IN ('LOW','MEDIUM','HIGH')) AND (context IS NULL OR context IN ('DEEP_WORK','ADMIN_WORK')) AND ("scopeId" IS NULL OR (energy IS NULL AND context IS NULL)));
ALTER TABLE "TaskChange" DROP CONSTRAINT "TaskChange_invariants";
ALTER TABLE "TaskChange" ADD CONSTRAINT "TaskChange_invariants" CHECK (
  "previousRevision" >= 0 AND revision = "previousRevision" + 1
  AND (("previousRevision" = 0) = ("beforeStatus" IS NULL))
  AND (("previousRevision" = 0) = ("beforePriority" IS NULL))
  AND kind IN ('CREATED','UPDATED','COMPLETED','REOPENED','DELETED','RESTORED','CHECKLIST_CREATED','CHECKLIST_UPDATED','CHECKLIST_DELETED','LABEL_ADDED','LABEL_REMOVED','ATTACHMENT_BOUND','ATTACHMENT_UNBOUND')
  AND cardinality(fields) BETWEEN 1 AND 15
  AND fields <@ ARRAY['energy','context','title','description','status','priority','parentTaskId','plannedStartAt','dueAt','scheduledDate','completedAt','deletedAt','checklistItems','labels','attachments']::text[]
);
ALTER TABLE "Goal" ADD COLUMN "targetText" VARCHAR(2000);
ALTER TABLE "Goal" ADD CONSTRAINT "Goal_targetText_personal" CHECK ("targetText" IS NULL OR ("scopeId" IS NULL AND char_length(btrim("targetText")) > 0));
CREATE TABLE "GoalTargetRevision" (id UUID PRIMARY KEY, "spaceId" UUID NOT NULL, "goalId" UUID NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0), "targetText" VARCHAR(2000), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "GoalTargetRevision_goalId_revision_key" ON "GoalTargetRevision"("goalId",revision);
CREATE INDEX "GoalTargetRevision_spaceId_goalId_createdAt_id_idx" ON "GoalTargetRevision"("spaceId","goalId","createdAt",id);
ALTER TABLE "GoalTargetRevision" ADD CONSTRAINT "GoalTargetRevision_spaceId_goalId_fkey" FOREIGN KEY ("spaceId","goalId") REFERENCES "Goal"("spaceId",id) ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "HabitEntry" DROP CONSTRAINT "HabitEntry_value_check";
ALTER TABLE "HabitEntry" ADD CONSTRAINT "HabitEntry_value_check" CHECK (kind IN ('CHECKBOX','QUANTITY','DURATION','SKIP','REST') AND state IN ('RECORDED','VOID') AND ((kind IN ('SKIP','REST') AND value IS NULL) OR (kind NOT IN ('SKIP','REST') AND value IS NOT NULL AND value>=0)) AND (kind<>'CHECKBOX' OR value IN (0,1)) AND (kind<>'DURATION' OR value=trunc(value)) AND length(timezone)>0 AND length("recordedTimezone")>0);
CREATE UNIQUE INDEX "HabitEntry_current_rest" ON "HabitEntry" ("habitId","localDate") WHERE "current" AND state='RECORDED' AND kind='REST';
ALTER TABLE "CaptureItem" ADD COLUMN origin VARCHAR(12), ADD COLUMN "snoozedUntil" TIMESTAMPTZ(3), ADD COLUMN "targetEventId" UUID, ADD COLUMN "targetReminderId" UUID, ADD COLUMN "targetBrainDumpPageId" UUID;
ALTER TABLE "CaptureItem" DROP CONSTRAINT "CaptureItem_values";
ALTER TABLE "CaptureItem" ADD CONSTRAINT "CaptureItem_values" CHECK (revision>0 AND type IN ('TASK','NOTE','EXPENSE','HABIT_LOG','JOURNAL','VOICE_MEMO','DRAFT') AND state IN ('INBOX','TRIAGED','ARCHIVED','SNOOZED','DROPPED') AND char_length(text)<=50000 AND octet_length(text)<=100000 AND ((type='VOICE_MEMO' AND "voiceFileId" IS NOT NULL) OR (type<>'VOICE_MEMO' AND char_length(btrim(text))>0)));
ALTER TABLE "CaptureItem" DROP CONSTRAINT "CaptureItem_target_values";
ALTER TABLE "CaptureItem" ADD CONSTRAINT "CaptureItem_target_values" CHECK ((state='TRIAGED' AND num_nonnulls("targetTaskId","targetNoteId","targetJournalId","targetHabitEntryId","targetTransactionId","targetEventId","targetReminderId","targetBrainDumpPageId")=1) OR (state IN ('INBOX','ARCHIVED','SNOOZED','DROPPED') AND num_nonnulls("targetTaskId","targetNoteId","targetJournalId","targetHabitEntryId","targetTransactionId","targetEventId","targetReminderId","targetBrainDumpPageId")=0));
ALTER TABLE "CaptureItem" ADD CONSTRAINT "CaptureItem_inbox_metadata" CHECK ((origin IS NULL OR origin IN ('quick-add','voice','share','note','brain-dump')) AND (state<>'SNOOZED' OR "snoozedUntil" IS NOT NULL));
ALTER TABLE "CaptureItem" ADD CONSTRAINT "CaptureItem_spaceId_targetEventId_fkey" FOREIGN KEY ("spaceId","targetEventId") REFERENCES "CalendarEvent"("spaceId",id) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "CaptureItem" ADD CONSTRAINT "CaptureItem_spaceId_targetReminderId_fkey" FOREIGN KEY ("spaceId","targetReminderId") REFERENCES "Reminder"("spaceId",id) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "CaptureItem" ADD CONSTRAINT "CaptureItem_spaceId_targetBrainDumpPageId_fkey" FOREIGN KEY ("spaceId","targetBrainDumpPageId") REFERENCES "BrainDumpPage"("spaceId",id) ON DELETE NO ACTION ON UPDATE NO ACTION;
