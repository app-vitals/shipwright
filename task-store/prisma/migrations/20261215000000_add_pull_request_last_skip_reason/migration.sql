-- Record the reason of the most recent skip on a PR so the auto-block text
-- can name it. Nullable; no backfill.

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN "lastSkipReason" TEXT;
