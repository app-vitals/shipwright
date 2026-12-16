/**
 * task-store/src/drop-plan-document-columns-migration.integration.test.ts
 *
 * Migration-safety tests for 20261129010000_drop_plan_document_legacy_columns
 * (session-documents-simplify-2.3).
 *
 * The migration drops `state`, `owner`, `plannedAt`, `commitSha` and `title`
 * from PlanDocument plus the PlanDocumentState enum. The thing to prove is
 * that it applies cleanly on a table holding rows with every dropped column
 * populated, and that the kept columns (and the [accountId, session, kind,
 * number] key) come through unchanged. This test re-creates the pre-migration
 * shape via raw SQL, seeds rows, runs the exact SQL shipped in migration.sql
 * (read off disk), then asserts through raw queries and the Prisma client.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261129010000_drop_plan_document_legacy_columns",
  "migration.sql",
);

const DROPPED_COLUMNS = [
  "title",
  "owner",
  "state",
  "commitSha",
  "plannedAt",
] as const;

const KEPT_COLUMNS = [
  "id",
  "accountId",
  "session",
  "kind",
  "number",
  "repo",
  "path",
  "ownerId",
  "ownerType",
  "repos",
  "prUrl",
  "originTaskId",
  "createdAt",
  "updatedAt",
] as const;

function migrationStatements(): string[] {
  return readFileSync(MIGRATION_SQL_PATH, "utf8")
    .split(";")
    .map((s) =>
      s
        .split("\n")
        .filter((l) => !l.trimStart().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((s) => s.length > 0);
}

/** Re-create the pre-migration shape (idempotent). */
async function revert(prisma: PrismaClient): Promise<void> {
  // The pre-migration shape still has the ACM-3.1 principal columns.
  await prisma.$executeRawUnsafe(
    'ALTER TABLE "PlanDocument" ADD COLUMN IF NOT EXISTS "ownerId" TEXT, ADD COLUMN IF NOT EXISTS "ownerType" TEXT;',
  );
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "PlanDocument" ${DROPPED_COLUMNS.map((c) => `DROP COLUMN IF EXISTS "${c}"`).join(", ")};`,
  );
  await prisma.$executeRawUnsafe('DROP TYPE IF EXISTS "PlanDocumentState";');
  await prisma.$executeRawUnsafe(
    `CREATE TYPE "PlanDocumentState" AS ENUM ('draft', 'pr_open', 'merged', 'abandoned');`,
  );
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "PlanDocument" ADD COLUMN "title" TEXT,
     ADD COLUMN "owner" TEXT,
     ADD COLUMN "state" "PlanDocumentState" NOT NULL DEFAULT 'draft',
     ADD COLUMN "commitSha" TEXT,
     ADD COLUMN "plannedAt" TIMESTAMP(3);`,
  );
}

async function runMigration(prisma: PrismaClient): Promise<void> {
  for (const statement of migrationStatements()) {
    await prisma.$executeRawUnsafe(statement);
  }
}

/** ACM-5.2 (20261130000000) later drops ownerId/ownerType from PlanDocument. */
const LATER_DROPPED_COLUMNS = ["ownerId", "ownerType"] as const;

/** quality-recording 4.1 (20261212020000) later adds these to PlanDocument. */
const LATER_ADDED_COLUMNS = ["pluginVersion", "model", "ranBy"] as const;

async function runLaterMigrations(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "PlanDocument" ${LATER_DROPPED_COLUMNS.map((c) => `DROP COLUMN IF EXISTS "${c}"`).join(", ")};`,
  );
}

async function columnNames(prisma: PrismaClient): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ column_name: string }>>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'PlanDocument';`,
  );
  return rows.map((r) => r.column_name);
}

describeOrSkip(
  "drop PlanDocument legacy columns migration (integration)",
  () => {
    let prisma: PrismaClient;

    beforeEach(async () => {
      prisma = createPrismaClient(TEST_DB as string);
      await prisma.$executeRawUnsafe('DELETE FROM "PlanDocument";');
      await revert(prisma);
    });

    afterEach(async () => {
      // Restore the post-migration shape for sibling suites sharing TEST_DB.
      await prisma.$executeRawUnsafe('DELETE FROM "PlanDocument";');
      await revert(prisma);
      await runMigration(prisma);
      await runLaterMigrations(prisma);
      await prisma.$disconnect();
    });

    it("only drops PlanDocument columns and the PlanDocumentState enum", () => {
      const statements = migrationStatements();
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        expect(statement).toMatch(
          /^(ALTER TABLE "PlanDocument" DROP COLUMN|DROP TYPE "PlanDocumentState")/,
        );
      }
    });

    it("applies on rows with every dropped column populated and keeps the rest", async () => {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "PlanDocument"
         ("id","accountId","session","kind","number","repo","path","title","owner",
          "ownerId","ownerType","repos","prUrl","state","commitSha","plannedAt",
          "originTaskId","updatedAt")
       VALUES
         ('d-full','default','s1','spec',1,'org/home','planning/s1/SPEC-0001.md','Title',
          'dev@example.com','m1','user',ARRAY['org/a']::TEXT[],
          'https://github.com/org/home/pull/1','merged','abc123', now(),'INI-1', now()),
         ('d-plan','default','s1','plan',1,'org/home','planning/s1/PLAN.md',NULL,
          NULL,NULL,NULL,ARRAY[]::TEXT[],NULL,'abandoned',NULL,NULL,NULL, now());`,
      );
      const keptSql = `SELECT ${KEPT_COLUMNS.map((c) => `"${c}"`).join(", ")}
      FROM "PlanDocument" ORDER BY "id";`;
      const before = await prisma.$queryRawUnsafe<unknown[]>(keptSql);

      await runMigration(prisma);

      const columns = await columnNames(prisma);
      for (const c of DROPPED_COLUMNS) expect(columns).not.toContain(c);
      for (const c of KEPT_COLUMNS) expect(columns).toContain(c);
      expect(await prisma.$queryRawUnsafe<unknown[]>(keptSql)).toEqual(before);

      const enums = await prisma.$queryRawUnsafe<unknown[]>(
        `SELECT 1 FROM pg_type WHERE typname = 'PlanDocumentState';`,
      );
      expect(enums).toHaveLength(0);
      const keys = await prisma.$queryRawUnsafe<unknown[]>(
        `SELECT 1 FROM pg_indexes WHERE tablename = 'PlanDocument'
       AND indexname = 'PlanDocument_accountId_session_kind_number_key';`,
      );
      expect(keys).toHaveLength(1);
    });

    it("leaves the reduced shape the Prisma client reads", async () => {
      await runMigration(prisma);
      await runLaterMigrations(prisma);
      const doc = await prisma.planDocument.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          session: "s2",
          kind: "spec",
          number: 1,
          repo: "org/home",
          path: "planning/s2/SPEC-0001.md",
        },
      });
      expect(Object.keys(doc).sort()).toEqual(
        [
          ...KEPT_COLUMNS.filter(
            (c) => !(LATER_DROPPED_COLUMNS as readonly string[]).includes(c),
          ),
          ...LATER_ADDED_COLUMNS,
        ].sort(),
      );
    });
  },
);
