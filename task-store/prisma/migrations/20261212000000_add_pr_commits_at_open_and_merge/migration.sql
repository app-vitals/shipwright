-- quality-recording 1.1: commit counts at PR open and at merge/close.
-- Additive only: both columns are nullable with no default, so existing rows
-- need no backfill and read back as unknown (NULL), never 0.

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN "commitsAtOpen" INTEGER,
ADD COLUMN "commitsAtMerge" INTEGER;
