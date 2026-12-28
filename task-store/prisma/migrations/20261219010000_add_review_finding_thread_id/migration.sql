-- Record the GitHub review thread id on posted inline findings.
-- Additive only: the column is nullable, so existing rows need no backfill.

-- AlterTable
ALTER TABLE "ReviewFinding" ADD COLUMN "threadId" TEXT;
