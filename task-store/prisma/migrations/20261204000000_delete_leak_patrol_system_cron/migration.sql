-- leak-patrol moved from an account-level system cron to an agent cron.
-- The seeder only inserts missing ids, so removing the seed leaves the
-- existing row behind, so this data-only migration deletes it. Idempotent: a
-- no-op when the row is absent. The cron was never enabled, but any trigger
-- rows are removed first (SystemCronTrigger.cronId is ON DELETE RESTRICT).
-- Other crons' definitions and trigger history are untouched.
DELETE FROM "SystemCronTrigger" WHERE "cronId" = 'leak-patrol';

DELETE FROM "SystemCronDefinition" WHERE "id" = 'leak-patrol';
