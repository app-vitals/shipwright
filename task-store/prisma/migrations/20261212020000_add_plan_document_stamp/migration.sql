-- quality-recording 4.1: plugin version, model and who-ran-it stamp on a
-- planning document. Additive only: nullable columns with no default, so
-- existing rows need no backfill and read back as unknown (NULL).

-- CreateEnum
CREATE TYPE "PlanDocumentRanBy" AS ENUM ('person', 'agent_with_person', 'agent_autonomous');

-- AlterTable
ALTER TABLE "PlanDocument" ADD COLUMN "pluginVersion" TEXT,
ADD COLUMN "model" TEXT,
ADD COLUMN "ranBy" "PlanDocumentRanBy";
