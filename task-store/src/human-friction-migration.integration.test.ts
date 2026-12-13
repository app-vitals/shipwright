/**
 * task-store/src/human-friction-migration.integration.test.ts
 *
 * Migration test for 20261212050000_add_human_friction (quality-recording
 * 6.3). Restores the pre-migration shape (the four columns dropped), seeds a
 * PullRequest row, runs the exact shipped SQL, then asserts the existing row
 * reads back unchanged with all four columns NULL (never 0) and that the
 * columns accept values.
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
  "20261212050000_add_human_friction",
  "migration.sql",
);

const PREFIX = "hfm-";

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

async function frictionColumns(
  prisma: PrismaClient,
): Promise<Array<{ column_name: string; is_nullable: string }>> {
  return prisma.$queryRawUnsafe(
    `SELECT column_name, is_nullable FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'PullRequest'
       AND column_name IN ('humanReviewComments', 'humanChangeRequests', 'approvalsDismissed', 'humanFrictionRecordedAt')
     ORDER BY column_name;`,
  );
}

async function dropFrictionColumns(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "PullRequest" DROP COLUMN IF EXISTS "humanReviewComments", DROP COLUMN IF EXISTS "humanChangeRequests", DROP COLUMN IF EXISTS "approvalsDismissed", DROP COLUMN IF EXISTS "humanFrictionRecordedAt";`,
  );
}

async function clear(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `DELETE FROM "PullRequest" WHERE "id" LIKE '${PREFIX}%';`,
  );
}

describeOrSkip("PR human-friction migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear(prisma);
    await dropFrictionColumns(prisma);
  });

  afterEach(async () => {
    // Leave the post-migration shape for sibling suites sharing TEST_DB.
    if ((await frictionColumns(prisma)).length === 0) {
      await runMigration(prisma);
    }
    await clear(prisma);
    await prisma.$disconnect();
  });

  it("adds all four columns as nullable", async () => {
    expect(await frictionColumns(prisma)).toEqual([]);
    await runMigration(prisma);
    expect(await frictionColumns(prisma)).toEqual([
      { column_name: "approvalsDismissed", is_nullable: "YES" },
      { column_name: "humanChangeRequests", is_nullable: "YES" },
      { column_name: "humanFrictionRecordedAt", is_nullable: "YES" },
      { column_name: "humanReviewComments", is_nullable: "YES" },
    ]);
  });

  it("leaves existing rows unchanged with all four null, not 0", async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","commitCount","reviewState","updatedAt")
       VALUES ('${PREFIX}pr-old','acct-old','org/repo', 9821, 7, 'posted', now());`,
    );

    await runMigration(prisma);

    const pr = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: `${PREFIX}pr-old` },
    });
    expect(pr.humanReviewComments).toBeNull();
    expect(pr.humanChangeRequests).toBeNull();
    expect(pr.approvalsDismissed).toBeNull();
    expect(pr.humanFrictionRecordedAt).toBeNull();
    expect(pr.commitCount).toBe(7);
    expect(pr.reviewState).toBe("posted");
    expect(pr.prNumber).toBe(9821);
  });

  it("accepts values on new rows", async () => {
    await runMigration(prisma);
    const created = await prisma.pullRequest.create({
      data: {
        id: `${PREFIX}pr-new`,
        accountId: "acct-new",
        repo: "org/repo",
        prNumber: 9822,
        humanReviewComments: 3,
        humanChangeRequests: 0,
        approvalsDismissed: 1,
        humanFrictionRecordedAt: "2026-12-12T10:00:00.000Z",
      },
    });
    expect(created.humanReviewComments).toBe(3);
    expect(created.humanChangeRequests).toBe(0);
    expect(created.approvalsDismissed).toBe(1);
    expect(created.humanFrictionRecordedAt).toBe("2026-12-12T10:00:00.000Z");
  });
});
