-- quality-recording 6.3: human-friction counts on PullRequest.
-- Additive only: four nullable columns, so existing rows need no backfill and
-- read back as never recorded (NULL, not 0).
ALTER TABLE "PullRequest" ADD COLUMN "humanReviewComments" INTEGER,
ADD COLUMN "humanChangeRequests" INTEGER,
ADD COLUMN "approvalsDismissed" INTEGER,
ADD COLUMN "humanFrictionRecordedAt" TEXT;
