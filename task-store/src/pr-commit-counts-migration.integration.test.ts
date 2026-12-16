/**
 * task-store/src/pr-commit-counts-migration.integration.test.ts
 *
 * Migration test for 20261212000000_add_pr_commits_at_open_and_merge
 * (quality-recording 1.1). Restores the pre-migration shape (the two columns
 * dropped), seeds a PullRequest row, runs the exact shipped SQL, then asserts
 * the existing row reads back unchanged with both counts NULL (unknown, never
 * 0) and that the columns accept values.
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
  "20261212000000_add_pr_commits_at_open_and_merge",
  "migration.sql",
);

const PREFIX = "pccm-";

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

async function countColumns(
  prisma: PrismaClient,
): Promise<Array<{ column_name: string; is_nullable: string }>> {
  return prisma.$queryRawUnsafe(
    `SELECT column_name, is_nullable FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'PullRequest'
       AND column_name IN ('commitsAtOpen', 'commitsAtMerge')
     ORDER BY column_name;`,
  );
}

async function dropCountColumns(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "PullRequest" DROP COLUMN IF EXISTS "commitsAtOpen", DROP COLUMN IF EXISTS "commitsAtMerge";`,
  );
}

async function clear(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `DELETE FROM "PullRequest" WHERE "id" LIKE '${PREFIX}%';`,
  );
}

describeOrSkip("PR commit counts migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear(prisma);
    await dropCountColumns(prisma);
  });

  afterEach(async () => {
    // Leave the post-migration shape for sibling suites sharing TEST_DB.
    if ((await countColumns(prisma)).length === 0) await runMigration(prisma);
    await clear(prisma);
    await prisma.$disconnect();
  });

  it("adds both columns as nullable", async () => {
    expect(await countColumns(prisma)).toEqual([]);
    await runMigration(prisma);
    expect(await countColumns(prisma)).toEqual([
      { column_name: "commitsAtMerge", is_nullable: "YES" },
      { column_name: "commitsAtOpen", is_nullable: "YES" },
    ]);
  });

  it("leaves existing rows unchanged with both counts null, not 0", async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","commitCount","reviewState","updatedAt")
       VALUES ('${PREFIX}pr-old','acct-old','org/repo', 9811, 7, 'posted', now());`,
    );

    await runMigration(prisma);

    const pr = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: `${PREFIX}pr-old` },
    });
    expect(pr.commitsAtOpen).toBeNull();
    expect(pr.commitsAtMerge).toBeNull();
    expect(pr.commitCount).toBe(7);
    expect(pr.reviewState).toBe("posted");
    expect(pr.prNumber).toBe(9811);
  });

  it("accepts values on new rows and on updates", async () => {
    await runMigration(prisma);
    const created = await prisma.pullRequest.create({
      data: {
        id: `${PREFIX}pr-new`,
        accountId: "acct-new",
        repo: "org/repo",
        prNumber: 9812,
        commitsAtOpen: 3,
      },
    });
    expect(created.commitsAtOpen).toBe(3);
    expect(created.commitsAtMerge).toBeNull();
    const updated = await prisma.pullRequest.update({
      where: { id: created.id },
      data: { commitsAtMerge: 5 },
    });
    expect(updated.commitsAtOpen).toBe(3);
    expect(updated.commitsAtMerge).toBe(5);
  });
});
