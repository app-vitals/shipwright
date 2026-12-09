/**
 * task-store/src/drop-email-owner-columns-migration.integration.test.ts
 *
 * Migration-safety tests for 20261130000000_drop_email_owner_columns (ACM-5.2).
 *
 * The migration drops Task.owner/ownerId/ownerType, Session.owner and
 * PlanDocument.ownerId/ownerType. Session.ownerId and Session.ownerType STAY:
 * the session is the only owner. This test re-creates the pre-migration shape
 * via raw SQL, seeds rows with every dropped column populated, runs the exact
 * SQL shipped in migration.sql (read off disk), then asserts through raw
 * queries and the Prisma client that the columns are gone and everything else,
 * including the session principal, comes through unchanged.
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
  "20261130000000_drop_email_owner_columns",
  "migration.sql",
);

const DROPPED: Record<string, readonly string[]> = {
  Task: ["owner", "ownerId", "ownerType"],
  Session: ["owner"],
  PlanDocument: ["ownerId", "ownerType"],
};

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
  for (const [table, columns] of Object.entries(DROPPED)) {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "${table}" ${columns.map((c) => `ADD COLUMN IF NOT EXISTS "${c}" TEXT`).join(", ")};`,
    );
  }
}

async function runMigration(prisma: PrismaClient): Promise<void> {
  for (const statement of migrationStatements()) {
    await prisma.$executeRawUnsafe(statement);
  }
}

async function columnNames(
  prisma: PrismaClient,
  table: string,
): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ column_name: string }>>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = '${table}';`,
  );
  return rows.map((r) => r.column_name);
}

async function clear(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe('DELETE FROM "PlanDocument";');
  // TaskEvent's FK is ON DELETE RESTRICT: sibling suites leave events behind.
  await prisma.$executeRawUnsafe('DELETE FROM "TaskEvent";');
  await prisma.$executeRawUnsafe('DELETE FROM "Task";');
  await prisma.$executeRawUnsafe('DELETE FROM "Session";');
}

describeOrSkip("drop email owner columns migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear(prisma);
    await revert(prisma);
  });

  afterEach(async () => {
    // Restore the post-migration shape for sibling suites sharing TEST_DB.
    await clear(prisma);
    await revert(prisma);
    await runMigration(prisma);
    await prisma.$disconnect();
  });

  it("only drops the owner columns on Task, Session and PlanDocument", () => {
    const statements = migrationStatements();
    expect(statements.length).toBe(3);
    for (const statement of statements) {
      expect(statement).toMatch(
        /^ALTER TABLE "(Task|Session|PlanDocument)" DROP COLUMN "owner/,
      );
      expect(statement).not.toMatch(/\b(ADD|RENAME)\b/);
    }
    // Session.ownerId / ownerType stay: nothing may name them.
    const sessionStatement = statements.find((s) =>
      s.startsWith('ALTER TABLE "Session"'),
    );
    expect(sessionStatement).toBe('ALTER TABLE "Session" DROP COLUMN "owner"');
  });

  it("applies on rows with every dropped column populated and keeps the rest", async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Session" ("slug","accountId","owner","ownerId","ownerType","homeRepo","updatedAt")
       VALUES ('s1','default','dev@example.com','mem_1','user','org/home', now()),
              ('s2','default','bot@example.com',NULL,NULL,NULL, now());`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Task" ("accountId","id","title","status","repo","session","owner","ownerId","ownerType","updatedAt")
       VALUES ('default', 't1','one','pending','org/a','s1','dev@example.com','mem_1','user', now()),
              ('default', 't2','two','done','org/a',NULL,NULL,NULL,NULL, now());`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PlanDocument" ("id","accountId","session","kind","number","repo","path","ownerId","ownerType","repos","updatedAt")
       VALUES ('d1','default','s1','plan',1,'org/home','planning/s1/PLAN.md','mem_1','user',ARRAY['org/a']::TEXT[], now());`,
    );

    const sessionSql = `SELECT "slug","accountId","title","homeRepo","ownerId","ownerType" FROM "Session" ORDER BY "slug";`;
    const taskSql = `SELECT "id","title","status","repo","session" FROM "Task" ORDER BY "id";`;
    const docSql = `SELECT "id","session","kind","number","repo","path","repos" FROM "PlanDocument";`;
    const before = {
      sessions: await prisma.$queryRawUnsafe<unknown[]>(sessionSql),
      tasks: await prisma.$queryRawUnsafe<unknown[]>(taskSql),
      docs: await prisma.$queryRawUnsafe<unknown[]>(docSql),
    };

    await runMigration(prisma);

    for (const [table, columns] of Object.entries(DROPPED)) {
      const present = await columnNames(prisma, table);
      for (const c of columns) expect(present).not.toContain(c);
    }
    // The session principal is the only owner left and is untouched.
    const sessionColumns = await columnNames(prisma, "Session");
    expect(sessionColumns).toContain("ownerId");
    expect(sessionColumns).toContain("ownerType");
    expect(await prisma.$queryRawUnsafe<unknown[]>(sessionSql)).toEqual(
      before.sessions,
    );
    expect(await prisma.$queryRawUnsafe<unknown[]>(taskSql)).toEqual(
      before.tasks,
    );
    expect(await prisma.$queryRawUnsafe<unknown[]>(docSql)).toEqual(
      before.docs,
    );
    const mine = await prisma.$queryRawUnsafe<
      Array<{ ownerId: string | null; ownerType: string | null }>
    >(`SELECT "ownerId","ownerType" FROM "Session" WHERE "slug"='s1';`);
    expect(mine).toEqual([{ ownerId: "mem_1", ownerType: "user" }]);
  });

  it("leaves the reduced shape the Prisma client reads and writes", async () => {
    await runMigration(prisma);
    const session = await prisma.session.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        slug: "s3",
        ownerId: "mem_3",
        ownerType: "user",
      },
    });
    expect(session).not.toHaveProperty("owner");
    expect(session.ownerId).toBe("mem_3");
    const task = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "t3",
        title: "x",
        status: "pending",
        session: "s3",
      },
    });
    for (const c of DROPPED.Task) expect(task).not.toHaveProperty(c);
    const doc = await prisma.planDocument.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        session: "s3",
        kind: "plan",
        number: 1,
        repo: "org/home",
        path: "planning/s3/PLAN.md",
      },
    });
    for (const c of DROPPED.PlanDocument) expect(doc).not.toHaveProperty(c);
  });
});
