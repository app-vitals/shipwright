/**
 * task-store/src/pr-verdict-migration.integration.test.ts
 *
 * Migration test for 20261212010000_add_pr_quality_verdict (quality-recording
 * 3.1). Restores the pre-migration shape (columns and enums dropped), seeds a
 * PullRequest row, runs the exact shipped SQL, then asserts the existing row
 * reads back unchanged with no verdict and that the columns accept values.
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
  "20261212010000_add_pr_quality_verdict",
  "migration.sql",
);

const PREFIX = "pvm-";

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

async function verdictColumns(
  prisma: PrismaClient,
): Promise<Array<{ column_name: string; is_nullable: string }>> {
  return prisma.$queryRawUnsafe(
    `SELECT column_name, is_nullable FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'PullRequest'
       AND column_name LIKE 'verdict%'
     ORDER BY column_name;`,
  );
}

async function dropVerdict(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "PullRequest" DROP COLUMN IF EXISTS "verdictOutcome", DROP COLUMN IF EXISTS "verdictCommits", DROP COLUMN IF EXISTS "verdictCi", DROP COLUMN IF EXISTS "verdictReview", DROP COLUMN IF EXISTS "verdictMissedParts", DROP COLUMN IF EXISTS "verdictEvaluatedAt";`,
  );
  await prisma.$executeRawUnsafe(`DROP TYPE IF EXISTS "PrVerdictOutcome";`);
  await prisma.$executeRawUnsafe(`DROP TYPE IF EXISTS "PrVerdictPart";`);
}

async function clear(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `DELETE FROM "PullRequest" WHERE "id" LIKE '${PREFIX}%';`,
  );
}

describeOrSkip("PR quality verdict migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear(prisma);
    await dropVerdict(prisma);
  });

  afterEach(async () => {
    // Leave the post-migration shape for sibling suites sharing TEST_DB.
    if ((await verdictColumns(prisma)).length === 0) await runMigration(prisma);
    await clear(prisma);
    await prisma.$disconnect();
  });

  it("adds every verdict column as nullable (or defaulted)", async () => {
    expect(await verdictColumns(prisma)).toEqual([]);
    await runMigration(prisma);
    expect(await verdictColumns(prisma)).toEqual([
      { column_name: "verdictCi", is_nullable: "YES" },
      { column_name: "verdictCommits", is_nullable: "YES" },
      { column_name: "verdictEvaluatedAt", is_nullable: "YES" },
      { column_name: "verdictMissedParts", is_nullable: "YES" },
      { column_name: "verdictOutcome", is_nullable: "YES" },
      { column_name: "verdictReview", is_nullable: "YES" },
    ]);
  });

  it("leaves existing rows unchanged with no verdict", async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","commitCount","reviewState","state","updatedAt")
       VALUES ('${PREFIX}pr-old','acct-old','org/repo', 9821, 7, 'posted', 'merged', now());`,
    );

    await runMigration(prisma);

    const pr = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: `${PREFIX}pr-old` },
    });
    expect(pr.verdictOutcome).toBeNull();
    expect(pr.verdictCommits).toBeNull();
    expect(pr.verdictCi).toBeNull();
    expect(pr.verdictReview).toBeNull();
    expect(pr.verdictMissedParts).toEqual([]);
    expect(pr.verdictEvaluatedAt).toBeNull();
    expect(pr.commitCount).toBe(7);
    expect(pr.state).toBe("merged");
    expect(pr.prNumber).toBe(9821);
  });

  it("accepts verdict values on new rows and on updates", async () => {
    await runMigration(prisma);
    const created = await prisma.pullRequest.create({
      data: {
        id: `${PREFIX}pr-new`,
        accountId: "acct-new",
        repo: "org/repo",
        prNumber: 9822,
        verdictOutcome: "blank",
      },
    });
    expect(created.verdictOutcome).toBe("blank");
    const updated = await prisma.pullRequest.update({
      where: { id: created.id },
      data: {
        verdictOutcome: "missed",
        verdictCommits: "miss",
        verdictCi: "pass",
        verdictReview: "unknown",
        verdictMissedParts: ["commits"],
        verdictEvaluatedAt: "2026-12-12T00:00:00.000Z",
      },
    });
    expect(updated.verdictOutcome).toBe("missed");
    expect(updated.verdictMissedParts).toEqual(["commits"]);
  });
});
