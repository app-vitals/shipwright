-- one-shot-evidence 6.1: plugin version and model stamp on the review pass,
-- the dev-task hand-off and the patch record. Additive only: nullable columns
-- with no default, so existing rows need no backfill and read back as unknown.

-- AlterTable
ALTER TABLE "ReviewerOutcome" ADD COLUMN "pluginVersion" TEXT,
ADD COLUMN "stampModel" TEXT;

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "pluginVersion" TEXT,
ADD COLUMN "stampModel" TEXT;

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN "patchPluginVersion" TEXT,
ADD COLUMN "patchStampModel" TEXT;
