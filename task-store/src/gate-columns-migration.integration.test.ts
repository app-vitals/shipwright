/**
 * task-store/src/gate-columns-migration.integration.test.ts
 *
 * Migration test for 20261212030000_drop_gate_hold_and_miss_count
 * (single-blocking-mechanism-1.3). Restores the pre-migration shape (the
 * three legacy gate columns present), seeds PullRequest and Task rows, runs
 * the exact shipped SQL, then asserts the columns are gone and the existing
 * rows read back otherwise unchanged.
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
  "20261212030000_drop_gate_hold_and_miss_count",
  "migration.sql",
);

const PREFIX = "gcm-";

function migrationStatements(): string[] {
  return readFileSync(MIGRATION_SQL_PATH, "utf8")
    .split(";")
    .map((statement) =>
      statement
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((statement) => statement.length > 0);
}

async function runMigration(prisma: PrismaClient): Promise<void> {
  for (const statement of migrationStatements()) {
    await prisma.$executeRawUnsafe(statement);
  }
}

async function gateColumns(
  prisma: PrismaClient,
): Promise<Array<{ table_name: string; column_name: string }>> {
  return prisma.$queryRawUnsafe(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND column_name IN ('gateHold', 'gateMissCount')
     ORDER BY table_name, column_name;`,
  );
}

/** Puts the database back in the pre-migration shape (columns present). */
async function addGateColumns(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "PullRequest" ADD COLUMN IF NOT EXISTS "gateHold" TEXT, ADD COLUMN IF NOT EXISTS "gateMissCount" INTEGER NOT NULL DEFAULT 0;`,
  );
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "Task" ADD COLUMN IF NOT EXISTS "gateMissCount" INTEGER NOT NULL DEFAULT 0;`,
  );
}

async function clear(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `DELETE FROM "Task" WHERE "id" LIKE '${PREFIX}%';`,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM "PullRequest" WHERE "id" LIKE '${PREFIX}%';`,
  );
}

describeOrSkip("drop gate columns migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear(prisma);
    await addGateColumns(prisma);
  });

  afterEach(async () => {
    // Leave the post-migration shape for sibling suites sharing TEST_DB.
    if ((await gateColumns(prisma)).length > 0) await runMigration(prisma);
    await clear(prisma);
    await prisma.$disconnect();
  });

  it("drops the three columns", async () => {
    expect(await gateColumns(prisma)).toHaveLength(3);
    await runMigration(prisma);
    expect(await gateColumns(prisma)).toEqual([]);
  });

  it("leaves existing rows' other fields unchanged", async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","blocked","blockedReason","reviewState","gateHold","gateMissCount","updatedAt")
       VALUES ('${PREFIX}pr-old','acct-old','org/repo', 9801, true, 'held by hand', 'posted', 'old hold', 2, now());`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Task" ("id","accountId","title","status","repo","skipCount","gateMissCount","updatedAt")
       VALUES ('${PREFIX}t-old','acct-old','old task','pr_open','org/repo', 2, 1, now());`,
    );

    await runMigration(prisma);

    const pr = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: `${PREFIX}pr-old` },
    });
    expect(pr).not.toHaveProperty("gateHold");
    expect(pr).not.toHaveProperty("gateMissCount");
    expect(pr.blocked).toBe(true);
    expect(pr.blockedReason).toBe("held by hand");
    expect(pr.reviewState).toBe("posted");
    expect(pr.prNumber).toBe(9801);

    const task = await prisma.task.findUniqueOrThrow({
      where: { id: `${PREFIX}t-old` },
    });
    expect(task).not.toHaveProperty("gateMissCount");
    expect(task.title).toBe("old task");
    expect(task.status).toBe("pr_open");
    expect(task.skipCount).toBe(2);
  });
});
