-- Record severity, category and confidence on review findings.
-- Additive only: all three columns are nullable, so existing rows need no
-- backfill (they read NULL) and old payloads keep working.

-- AlterTable
ALTER TABLE "ReviewFinding"
ADD COLUMN "severity" TEXT,
ADD COLUMN "category" TEXT,
ADD COLUMN "confidence" INTEGER;
