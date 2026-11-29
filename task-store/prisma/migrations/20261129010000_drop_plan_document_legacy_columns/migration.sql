-- session-documents-simplify-2.3: drop the PlanDocument columns nothing reads
-- or writes any more. A document's PR status is derived from the PullRequest
-- row for its prUrl and planned-ness from tasks (specDocumentId), the session
-- owner is the only owner, and title/commitSha were never shown. The kept
-- columns and the [accountId, session, kind, number] key are untouched.

-- AlterTable
ALTER TABLE "PlanDocument" DROP COLUMN "commitSha",
DROP COLUMN "owner",
DROP COLUMN "plannedAt",
DROP COLUMN "state",
DROP COLUMN "title";

-- DropEnum
DROP TYPE "PlanDocumentState";
