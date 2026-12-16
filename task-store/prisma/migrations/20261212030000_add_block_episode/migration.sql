-- pipeline-friction 1.2: block episodes. Additive only: a new enum pair and a new
-- table; no existing table or column changes. Records already blocked have no
-- episode (no backfill).

-- CreateEnum
CREATE TYPE "BlockSubjectKind" AS ENUM ('task', 'pull_request');

-- CreateEnum
CREATE TYPE "BlockEpisodeEndedBy" AS ENUM ('auto', 'human', 'merged', 'cancelled');

-- CreateTable
CREATE TABLE "BlockEpisode" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "subjectKind" "BlockSubjectKind" NOT NULL,
    "subjectId" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "reasonText" TEXT,
    "checkName" TEXT,
    "resolver" TEXT NOT NULL,
    "hitl" BOOLEAN NOT NULL,
    "groupKey" TEXT,
    "startTime" TIMESTAMP(3) NOT NULL,
    "endTime" TIMESTAMP(3),
    "endedBy" "BlockEpisodeEndedBy",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BlockEpisode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BlockEpisode_accountId_subjectKind_subjectId_endTime_idx" ON "BlockEpisode"("accountId", "subjectKind", "subjectId", "endTime");

-- CreateIndex
CREATE INDEX "BlockEpisode_groupKey_idx" ON "BlockEpisode"("groupKey");

-- CreateIndex
CREATE INDEX "BlockEpisode_accountId_repo_startTime_idx" ON "BlockEpisode"("accountId", "repo", "startTime");
