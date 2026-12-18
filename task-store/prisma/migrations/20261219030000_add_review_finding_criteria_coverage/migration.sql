-- Record whether the linked task's criteria named each review finding.
-- Additive only: the column is nullable, so existing rows need no backfill.

-- AlterTable
ALTER TABLE "ReviewFinding"
ADD COLUMN "criteriaCoverage" TEXT;
