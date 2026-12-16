-- review-dispatch-gate-3.3: required-dispatch gate columns. Additive only:
-- gateHold is nullable, both gateMissCount columns default to 0, so existing
-- rows need no backfill.

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN "gateHold" TEXT,
ADD COLUMN "gateMissCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "gateMissCount" INTEGER NOT NULL DEFAULT 0;
