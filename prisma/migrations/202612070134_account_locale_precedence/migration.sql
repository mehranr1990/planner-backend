-- Existing language settings remain explicit. New accounts opt into the platform default.
ALTER TABLE "UserSettings" ADD COLUMN "localeExplicit" BOOLEAN NOT NULL DEFAULT true;
