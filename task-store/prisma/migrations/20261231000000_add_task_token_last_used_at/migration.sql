-- Last successful authentication of a token. Additive and nullable: existing
-- rows stay null until their next use.
ALTER TABLE "TaskToken" ADD COLUMN "lastUsedAt" TIMESTAMP(3);
