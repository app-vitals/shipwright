/**
 * task-store/src/ci-check-result-migration.integration.test.ts
 *
 * Migration test for 20261212030000_add_ci_check_result (pipeline-friction
 * 2.2). Restores the pre-migration shape (table, enums and the two PullRequest
 * columns dropped), seeds a PullRequest, runs the exact shipped SQL, then
 * asserts the existing row reads back unchanged with null CI columns, new
 * result rows can be written, and the repo+commit+workflow key is unique.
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
  "20261212030000_add_ci_check_result",
  "migration.sql",
);

const PREFIX = "ccrm-";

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

async function tableExists(prisma: PrismaClient): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_name = 'CiCheckResult';`,
  );
  return rows.length === 1;
}

async function ciColumns(prisma: PrismaClient): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ column_name: string }>>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'PullRequest'
       AND column_name IN ('ciCheckedAt', 'ciBaseRed')
     ORDER BY column_name;`,
  );
  return rows.map((r) => r.column_name);
}

/** Puts the database back in the pre-migration shape. */
async function dropCiShape(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "CiCheckResult";`);
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "PullRequest" DROP COLUMN IF EXISTS "ciCheckedAt", DROP COLUMN IF EXISTS "ciBaseRed";`,
  );
  await prisma.$executeRawUnsafe(`DROP TYPE IF EXISTS "CiPhase";`);
  await prisma.$executeRawUnsafe(`DROP TYPE IF EXISTS "CiVerdict";`);
}

async function clear(prisma: PrismaClient): Promise<void> {
  if (await tableExists(prisma)) {
    await prisma.$executeRawUnsafe(
      `DELETE FROM "CiCheckResult" WHERE "repo" = 'org/ccrm';`,
    );
  }
  await prisma.$executeRawUnsafe(
    `DELETE FROM "PullRequest" WHERE "id" LIKE '${PREFIX}%';`,
  );
}

async function seedPr(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","state","reviewCycles","updatedAt")
     VALUES ('${PREFIX}pr','acct-ccrm','org/ccrm', 9821, 'merged', 3, now());`,
  );
}

describeOrSkip("CI check result migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    if (!(await tableExists(prisma))) await runMigration(prisma);
    await clear(prisma);
    await dropCiShape(prisma);
  });

  afterEach(async () => {
    // Leave the post-migration shape for sibling suites sharing TEST_DB.
    if (!(await tableExists(prisma))) await runMigration(prisma);
    await clear(prisma);
    await prisma.$disconnect();
  });

  it("adds the table and both PullRequest columns", async () => {
    expect(await tableExists(prisma)).toBe(false);
    expect(await ciColumns(prisma)).toEqual([]);
    await runMigration(prisma);
    expect(await tableExists(prisma)).toBe(true);
    expect(await ciColumns(prisma)).toEqual(["ciBaseRed", "ciCheckedAt"]);
  });

  it("leaves an existing PR unchanged with null CI columns", async () => {
    await seedPr(prisma);
    await runMigration(prisma);
    const pr = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: `${PREFIX}pr` },
    });
    expect(pr.state).toBe("merged");
    expect(pr.reviewCycles).toBe(3);
    expect(pr.ciCheckedAt).toBeNull();
    expect(pr.ciBaseRed).toBeNull();
  });

  it("accepts a result with null optional fields and enforces the unique key", async () => {
    await seedPr(prisma);
    await runMigration(prisma);
    const row = {
      accountId: "acct-ccrm",
      prRecordId: `${PREFIX}pr`,
      repo: "org/ccrm",
      commitSha: "abc",
      workflowName: "CI",
      phase: "post_merge" as const,
      attemptCount: 1,
    };
    const created = await prisma.ciCheckResult.create({ data: row });
    expect(created.firstConclusion).toBeNull();
    expect(created.finalConclusion).toBeNull();
    expect(created.verdict).toBeNull();
    expect(created.classification).toBeNull();
    expect(created.failedJobNames).toBeNull();
    await expect(
      (async () => prisma.ciCheckResult.create({ data: row }))(),
    ).rejects.toThrow();
    // Another account may hold the same repo, commit and workflow.
    await prisma.ciCheckResult.create({
      data: { ...row, accountId: "acct-other", prRecordId: null },
    });
    await prisma.ciCheckResult.deleteMany({ where: { repo: "org/ccrm" } });
  });
});
