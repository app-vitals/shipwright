-- Link a PR record to the task that opened it. Nullable, no backfill.

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN "taskId" TEXT;
