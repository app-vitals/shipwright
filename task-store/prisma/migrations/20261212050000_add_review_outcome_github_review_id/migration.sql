-- quality-recording-6.1: GitHub id of the posted review, set after posting.
-- Additive only: one nullable column, so existing rows need no backfill.

-- AlterTable
ALTER TABLE "ReviewerOutcome" ADD COLUMN "githubReviewId" TEXT;
