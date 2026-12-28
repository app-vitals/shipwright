-- Store the original text of a review finding that was rewritten for privacy.
-- Additive only: one nullable column with no default, so existing rows need no
-- backfill and read back as NULL.

-- AlterTable
ALTER TABLE "ReviewFinding" ADD COLUMN "originalText" TEXT;
