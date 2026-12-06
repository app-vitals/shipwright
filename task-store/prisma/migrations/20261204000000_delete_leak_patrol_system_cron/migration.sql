-- leak-patrol moved from an account-level system cron to an agent cron.
-- The seeder only inserts missing ids, so removing the seed leaves the
-- existing row behind, so this data-only migration deletes it. Idempotent: a
-- no-op when the rows are absent. RepoCronRun and PatrolFinding have no FK to
-- the definition, so nothing cascades. Their leak-patrol rows are deleted
-- explicitly so the old system-cron history does not mix with the agent cron,
-- which keeps the same cronId. The cron was never enabled, but any trigger
-- rows are removed before the definition (SystemCronTrigger.cronId is
-- ON DELETE RESTRICT). Other crons' definitions, trigger history, runs and
-- findings are untouched.
DELETE FROM "RepoCronRun" WHERE "cronId" = 'leak-patrol';

DELETE FROM "PatrolFinding" WHERE "cronId" = 'leak-patrol';

DELETE FROM "SystemCronTrigger" WHERE "cronId" = 'leak-patrol';

DELETE FROM "SystemCronDefinition" WHERE "id" = 'leak-patrol';
