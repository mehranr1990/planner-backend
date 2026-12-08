-- Additive Personal label metadata. Existing assignments and DELETE semantics remain intact.
ALTER TABLE "Label" ADD COLUMN "color" VARCHAR(7),
  ADD COLUMN "archivedAt" TIMESTAMPTZ(3);
ALTER TABLE "Label" ADD CONSTRAINT "Label_color_check"
  CHECK ("color" IS NULL OR "color" ~ '^#[0-9a-fA-F]{6}$');
