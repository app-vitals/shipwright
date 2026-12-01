-- Additive: index for latest-by-repo queries that carry no accountId (admin tokens).

-- CreateIndex
CREATE INDEX "RepoCronRun_cronId_repo_finishedAt_idx" ON "RepoCronRun"("cronId", "repo", "finishedAt");
