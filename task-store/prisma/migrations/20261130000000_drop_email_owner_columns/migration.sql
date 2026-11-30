-- ACM-5.2: contract step. Session is the only owner (ACM-8.6), so drop the
-- owner columns nothing reads or writes any more:
--   Task:         owner, ownerId, ownerType
--   Session:      owner (the email, ownerId and ownerType STAY)
--   PlanDocument: ownerId, ownerType (its email column went in
--                 20261129010000_drop_plan_document_legacy_columns)
-- An owner email is still accepted as API input and resolved to
-- Session.ownerId through the principal lookup, it is just no longer stored.

-- AlterTable
ALTER TABLE "Task" DROP COLUMN "owner",
DROP COLUMN "ownerId",
DROP COLUMN "ownerType";

-- AlterTable
ALTER TABLE "Session" DROP COLUMN "owner";

-- AlterTable
ALTER TABLE "PlanDocument" DROP COLUMN "ownerId",
DROP COLUMN "ownerType";
