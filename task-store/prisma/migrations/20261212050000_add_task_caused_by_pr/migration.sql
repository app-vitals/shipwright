-- quality-recording 7.1: defect-source link on a task. Additive only: one
-- nullable column with no default, so existing rows need no backfill and read
-- back as NULL. `causedByPr` ("org/repo#number") is the PR the defect came
-- from, distinct from "pr" (the PR the task itself produces).

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "causedByPr" TEXT;
