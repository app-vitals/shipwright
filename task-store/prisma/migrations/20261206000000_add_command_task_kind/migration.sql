-- Additive only: new `command` task kind. A command-shaped task is claimed,
-- dispatched and closed via POST /tasks/{id}/complete or /fail (never pr_open).

-- AlterEnum
ALTER TYPE "TaskKind" ADD VALUE 'command';
