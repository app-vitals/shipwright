-- Record sibling-repo usage and an advisory marker on review passes.
-- Additive only: every column is nullable or has a default, so existing rows
-- need no backfill (flags read false, lists read empty, the rest NULL) and old
-- payloads keep working.

-- AlterTable
ALTER TABLE "ReviewerOutcome"
ADD COLUMN "siblingMode" TEXT,
ADD COLUMN "siblingsOffered" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "privateScanStatus" TEXT,
ADD COLUMN "privateScanReason" TEXT,
ADD COLUMN "privateScanMs" INTEGER,
ADD COLUMN "siblingsOpened" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "ReviewFinding"
ADD COLUMN "advisory" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "siblingsRelied" TEXT[] DEFAULT ARRAY[]::TEXT[];
