-- quality-recording-2.1: per-reviewer review outcomes and per-finding records.
-- Additive only: two new tables and one enum. No existing table or the
-- findings ledger (PrFinding) is changed. Rows cascade with their PR.

-- CreateEnum
CREATE TYPE "ReviewFindingVerification" AS ENUM ('verified', 'dropped', 'unverified');

-- CreateTable
CREATE TABLE "ReviewerOutcome" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "prRecordId" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "passKey" TEXT NOT NULL,
    "commitSha" TEXT,
    "reviewCycle" INTEGER,
    "reviewerType" TEXT NOT NULL,
    "model" TEXT,
    "returnedCount" INTEGER NOT NULL,
    "survivedCount" INTEGER NOT NULL,
    "postedCount" INTEGER NOT NULL,
    "verdict" TEXT NOT NULL,
    "totalFindings" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReviewerOutcome_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReviewFinding" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "prRecordId" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "passKey" TEXT NOT NULL,
    "commitSha" TEXT,
    "reviewCycle" INTEGER,
    "position" INTEGER NOT NULL,
    "reviewers" TEXT[],
    "verification" "ReviewFindingVerification" NOT NULL,
    "posted" BOOLEAN NOT NULL,
    "file" TEXT,
    "line" INTEGER,
    "title" TEXT NOT NULL,
    "commentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReviewFinding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReviewerOutcome_accountId_idx" ON "ReviewerOutcome"("accountId");

-- CreateIndex
CREATE INDEX "ReviewerOutcome_repo_reviewerType_idx" ON "ReviewerOutcome"("repo", "reviewerType");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewerOutcome_prRecordId_passKey_reviewerType_key" ON "ReviewerOutcome"("prRecordId", "passKey", "reviewerType");

-- CreateIndex
CREATE INDEX "ReviewFinding_accountId_idx" ON "ReviewFinding"("accountId");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewFinding_prRecordId_passKey_position_key" ON "ReviewFinding"("prRecordId", "passKey", "position");

-- AddForeignKey
ALTER TABLE "ReviewerOutcome" ADD CONSTRAINT "ReviewerOutcome_prRecordId_fkey" FOREIGN KEY ("prRecordId") REFERENCES "PullRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewFinding" ADD CONSTRAINT "ReviewFinding_prRecordId_fkey" FOREIGN KEY ("prRecordId") REFERENCES "PullRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

