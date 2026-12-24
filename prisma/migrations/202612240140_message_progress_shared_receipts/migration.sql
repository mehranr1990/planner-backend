-- P11B: receipt facts that were shareable at the moment a direct pair was blocked.
-- Additive and nullable; no data is rewritten. NULL = "not recorded" (rows acknowledged before this change):
-- while a pair is blocked such rows keep the conservative behaviour (receipt facts suppressed, pre-block facts never guessed).
ALTER TABLE "MessageProgress" ADD COLUMN "sharedDeliveredThrough" BIGINT;
ALTER TABLE "MessageProgress" ADD COLUMN "sharedReadThrough" BIGINT;
ALTER TABLE "MessageProgress" ADD CONSTRAINT "MessageProgress_shared_watermarks" CHECK (
  ("sharedDeliveredThrough" IS NULL AND "sharedReadThrough" IS NULL)
  OR ("sharedDeliveredThrough" IS NOT NULL AND "sharedReadThrough" IS NOT NULL AND "sharedReadThrough" >= 0 AND "sharedDeliveredThrough" >= "sharedReadThrough")
);
