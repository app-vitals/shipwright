-- ACM-3.1: additive only. Nullable ownerId/ownerType on Task, Session and
-- PlanDocument. No defaults, constraints or indexes. The email `owner` columns stay.

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "ownerId" TEXT,
ADD COLUMN "ownerType" TEXT;

-- AlterTable
ALTER TABLE "Session" ADD COLUMN "ownerId" TEXT,
ADD COLUMN "ownerType" TEXT;

-- AlterTable
ALTER TABLE "PlanDocument" ADD COLUMN "ownerId" TEXT,
ADD COLUMN "ownerType" TEXT;
