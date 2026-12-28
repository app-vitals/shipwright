-- Per-cron, per-account cap on unfinished tasks per repo. Additive: existing
-- rows take the default.
ALTER TABLE "SystemCronDefinition" ADD COLUMN "maxOpenTasks" INTEGER NOT NULL DEFAULT 3;
