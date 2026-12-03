-- Read-only token scope. Additive: existing tokens default to writable.
ALTER TABLE "TaskToken" ADD COLUMN "readOnly" BOOLEAN NOT NULL DEFAULT false;
