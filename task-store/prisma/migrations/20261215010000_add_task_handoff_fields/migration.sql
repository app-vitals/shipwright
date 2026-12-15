-- dev-task hand-off fields. Additive only: three nullable columns with no
-- default, so existing rows need no backfill and read back as NULL.
-- docsSkipReason: why the docs-refresher was skipped. specComplianceResult:
-- JSON array of {criterion, result: met|partial|not_met}. ciGateResult: CI
-- gate outcome (e.g. passed|failed|none).

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "docsSkipReason" TEXT,
ADD COLUMN "specComplianceResult" JSONB,
ADD COLUMN "ciGateResult" TEXT;
