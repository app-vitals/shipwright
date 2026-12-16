-- pipeline-friction-2.2: CI workflow results and the PR base-red result.
-- Additive only: two enums, one new table and two nullable PullRequest
-- columns, so existing rows need no backfill and read back as never checked.

-- CreateEnum
CREATE TYPE "CiPhase" AS ENUM ('pre_merge', 'post_merge');

-- CreateEnum
CREATE TYPE "CiVerdict" AS ENUM ('flake', 'real', 'unknown');

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN "ciCheckedAt" TEXT,
ADD COLUMN "ciBaseRed" BOOLEAN;

-- CreateTable
CREATE TABLE "CiCheckResult" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "prRecordId" TEXT,
    "repo" TEXT NOT NULL,
    "commitSha" TEXT NOT NULL,
    "workflowName" TEXT NOT NULL,
    "phase" "CiPhase" NOT NULL,
    "firstConclusion" TEXT,
    "finalConclusion" TEXT,
    "attemptCount" INTEGER NOT NULL,
    "verdict" "CiVerdict",
    "classification" TEXT,
    "failedJobNames" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CiCheckResult_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CiCheckResult_prRecordId_idx" ON "CiCheckResult"("prRecordId");

-- CreateIndex
CREATE INDEX "CiCheckResult_repo_commitSha_idx" ON "CiCheckResult"("repo", "commitSha");

-- CreateIndex
CREATE UNIQUE INDEX "CiCheckResult_accountId_repo_commitSha_workflowName_key" ON "CiCheckResult"("accountId", "repo", "commitSha", "workflowName");

-- AddForeignKey
ALTER TABLE "CiCheckResult" ADD CONSTRAINT "CiCheckResult_prRecordId_fkey" FOREIGN KEY ("prRecordId") REFERENCES "PullRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
