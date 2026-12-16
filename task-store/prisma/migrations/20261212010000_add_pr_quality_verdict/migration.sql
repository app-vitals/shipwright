-- quality-recording 3.1: PR quality verdict columns.
-- Additive only: new enums plus nullable columns (and an empty-array default
-- for the missed-parts list), so existing rows need no backfill and read back
-- as never evaluated (NULL outcome).

-- CreateEnum
CREATE TYPE "PrVerdictOutcome" AS ENUM ('perfect', 'missed', 'closed_without_merge', 'blank');

-- CreateEnum
CREATE TYPE "PrVerdictPart" AS ENUM ('pass', 'miss', 'unknown');

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN "verdictOutcome" "PrVerdictOutcome",
ADD COLUMN "verdictCommits" "PrVerdictPart",
ADD COLUMN "verdictCi" "PrVerdictPart",
ADD COLUMN "verdictReview" "PrVerdictPart",
ADD COLUMN "verdictMissedParts" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "verdictEvaluatedAt" TEXT;
