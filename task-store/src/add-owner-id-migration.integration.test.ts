/**
 * task-store/src/add-owner-id-migration.integration.test.ts
 *
 * Migration-safety tests for 20261129000000_add_owner_id_owner_type (ACM-3.1).
 *
 * The migration adds nullable `ownerId` / `ownerType` TEXT columns to Task,
 * Session and PlanDocument: purely additive, no defaults, no constraints. This
 * test reverts the migration via raw SQL, seeds pre-migration rows, runs the
 * exact SQL shipped in migration.sql (read off disk), then asserts.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261129000000_add_owner_id_owner_type",
  "migration.sql",
);

const TABLES = ["Task", "Session", "PlanDocument"] as const;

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

async function revert(prisma: PrismaClient): Promise<void> {
  for (const table of TABLES) {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "ownerId", DROP COLUMN IF EXISTS "ownerType";`,
    );
  }
}

async function runMigration(prisma: PrismaClient): Promise<void> {
  for (const statement of migrationStatements()) {
    await prisma.$executeRawUnsafe(statement);
  }
}

async function clear(prisma: PrismaClient): Promise<void> {
  await prisma.taskEvent.deleteMany();
  await prisma.$executeRawUnsafe('DELETE FROM "Task";');
  await prisma.$executeRawUnsafe('DELETE FROM "Session";');
  await prisma.$executeRawUnsafe('DELETE FROM "PlanDocument";');
}

describeOrSkip("add ownerId/ownerType migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear(prisma);
    await revert(prisma);
  });

  afterEach(async () => {
    await clear(prisma);
    await revert(prisma);
    await runMigration(prisma);
    await prisma.$disconnect();
  });

  async function seedPreMigrationRows(): Promise<void> {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Task" ("id","title","status","repo","owner","updatedAt")
       VALUES ('t-own','a','pending','a/b','Dev@Example.com', now()),
              ('t-none','b','pending','a/b', NULL, now());`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Session" ("slug","owner","updatedAt") VALUES ('s-own','dev@example.com', now());`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PlanDocument" ("id","session","kind","number","repo","path","owner","updatedAt")
       VALUES ('d-own','s-own','plan',1,'a/b','planning/s-own/PLAN.md','dev@example.com', now());`,
    );
  }

  it("adds nullable ownerId/ownerType to all three tables, leaving existing rows untouched", async () => {
    await seedPreMigrationRows();
    await runMigration(prisma);

    for (const table of TABLES) {
      const rows = await prisma.$queryRawUnsafe<
        Array<{ ownerId: string | null; ownerType: string | null }>
      >(`SELECT "ownerId","ownerType" FROM "${table}";`);
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r.ownerId).toBeNull();
        expect(r.ownerType).toBeNull();
      }
    }
    const owners = await prisma.$queryRawUnsafe<Array<{ owner: string }>>(
      `SELECT "owner" FROM "Task" WHERE "id"='t-own';`,
    );
    expect(owners[0]?.owner).toBe("Dev@Example.com");
  });

  it("is additive: columns are nullable TEXT with no default, and no constraints or indexes are added", async () => {
    await runMigration(prisma);

    const cols = await prisma.$queryRawUnsafe<
      Array<{
        table_name: string;
        column_name: string;
        is_nullable: string;
        column_default: string | null;
        data_type: string;
      }>
    >(
      `SELECT table_name, column_name, is_nullable, column_default, data_type
       FROM information_schema.columns
       WHERE table_name IN ('Task','Session','PlanDocument')
         AND column_name IN ('ownerId','ownerType');`,
    );
    expect(cols).toHaveLength(6);
    for (const c of cols) {
      expect(c.is_nullable).toBe("YES");
      expect(c.column_default).toBeNull();
      expect(c.data_type).toBe("text");
    }

    const idx = await prisma.$queryRawUnsafe<Array<{ indexname: string }>>(
      `SELECT indexname FROM pg_indexes WHERE indexdef ILIKE '%ownerId%' OR indexdef ILIKE '%ownerType%';`,
    );
    expect(idx).toEqual([]);
  });

  it("round-trips ownerId/ownerType through the Prisma client", async () => {
    await runMigration(prisma);
    const t = await prisma.task.create({
      data: {
        id: "t-rt",
        title: "x",
        status: "pending",
        repo: "a/b",
        ownerId: "mem_1",
        ownerType: "user",
      },
    });
    expect(t.ownerId).toBe("mem_1");
    expect(t.ownerType).toBe("user");
  });
});
