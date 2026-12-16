-- SCPA-1.2: key system crons and their triggers by account so the same cron id
-- can exist in several accounts.
--
-- Widening only: no column is dropped and no existing row is updated. No
-- backfill is needed because cron ids are unique today (the old primary key was
-- "id" alone), so every existing row already satisfies the wider keys.

-- DropForeignKey
ALTER TABLE "SystemCronTrigger" DROP CONSTRAINT "SystemCronTrigger_cronId_fkey";

-- DropIndex
DROP INDEX "SystemCronTrigger_cronId_scheduledFor_key";

-- AlterTable
ALTER TABLE "SystemCronDefinition" DROP CONSTRAINT "SystemCronDefinition_pkey",
ADD CONSTRAINT "SystemCronDefinition_pkey" PRIMARY KEY ("accountId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "SystemCronTrigger_accountId_cronId_scheduledFor_key" ON "SystemCronTrigger"("accountId", "cronId", "scheduledFor");

-- AddForeignKey
ALTER TABLE "SystemCronTrigger" ADD CONSTRAINT "SystemCronTrigger_accountId_cronId_fkey" FOREIGN KEY ("accountId", "cronId") REFERENCES "SystemCronDefinition"("accountId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
