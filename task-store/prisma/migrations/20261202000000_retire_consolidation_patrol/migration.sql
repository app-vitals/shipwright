-- RDY-6.1: retire the `consolidation-patrol` system cron, renamed to
-- `duplication-patrol`. Data-only, no schema change. Idempotent.
--
-- No data is backfilled: the rows keyed on the old id (claimed trigger slots,
-- recorded runs, tracked findings) are deleted and pattern tracking restarts
-- from zero under the new id. The seeder only inserts missing ids and there is
-- no delete route, so this migration is the retirement path. The new
-- `duplication-patrol` definition is inserted DISABLED by the boot seeder
-- (SystemCronService.seedDefaults), and operators must enable and scope it.
--
-- Triggers go before the definition (SystemCronTrigger.cronId is an
-- ON DELETE RESTRICT foreign key). Tasks the old cron created keep their ids
-- and provenance: they are work history, not cron state.
DELETE FROM "SystemCronTrigger" WHERE "cronId" = 'consolidation-patrol';

DELETE FROM "RepoCronRun" WHERE "cronId" = 'consolidation-patrol';

DELETE FROM "PatrolFinding" WHERE "cronId" = 'consolidation-patrol';

DELETE FROM "SystemCronDefinition" WHERE "id" = 'consolidation-patrol';
