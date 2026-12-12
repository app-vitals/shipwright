-- single-blocking-mechanism-1.3: drop the legacy gate hold / miss-counter
-- columns. Nothing reads or writes them any more (the miss count is derived
-- from gate events and `blocked` is the single blocking mechanism).

-- AlterTable
ALTER TABLE "PullRequest" DROP COLUMN "gateHold",
DROP COLUMN "gateMissCount";

-- AlterTable
ALTER TABLE "Task" DROP COLUMN "gateMissCount";
