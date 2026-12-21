-- BE-18: optional per-ledger currency for Social groups and activities.
-- Additive only: existing rows stay valid (NULL = not yet chosen). Immutability after the first
-- expense or settlement is enforced transactionally by the Social service.
ALTER TABLE "SocialGroup" ADD COLUMN "ledgerCurrency" VARCHAR(3);
ALTER TABLE "SocialGroup" ADD CONSTRAINT "SocialGroup_ledgerCurrency_check" CHECK ("ledgerCurrency" IS NULL OR "ledgerCurrency" ~ '^[A-Z]{3}$');
ALTER TABLE "SocialActivity" ADD COLUMN "ledgerCurrency" VARCHAR(3);
ALTER TABLE "SocialActivity" ADD CONSTRAINT "SocialActivity_ledgerCurrency_check" CHECK ("ledgerCurrency" IS NULL OR "ledgerCurrency" ~ '^[A-Z]{3}$');
