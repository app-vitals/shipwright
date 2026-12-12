-- Optional explicit block reason code on Task and PullRequest (pipeline-friction 1.3).
-- Nullable and additive: older writers never set it.
ALTER TABLE "Task" ADD COLUMN "blockedReasonCode" TEXT;
ALTER TABLE "PullRequest" ADD COLUMN "blockedReasonCode" TEXT;
