-- account-consistency-7.3: every account-scoped row now names its account
-- explicitly, so drop the 'default' column default. An insert without an
-- accountId fails at the database (NOT NULL). Default-only change: no row is
-- rewritten, and rows written under the old default keep accountId 'default'.

-- AlterTable
ALTER TABLE "Task" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "PullRequest" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "VerificationCheck" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "CoverageSnapshot" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "ReadinessSnapshot" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "RepoCronRun" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "PatrolFinding" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "Session" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "PlanDocument" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "SystemCronDefinition" ALTER COLUMN "accountId" DROP DEFAULT;

-- AlterTable
ALTER TABLE "SystemCronTrigger" ALTER COLUMN "accountId" DROP DEFAULT;
