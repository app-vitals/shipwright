/**
 * task-store/src/review-pass-tables-migration.integration.test.ts
 *
 * Migration test for 20261212000000_add_reviewer_outcome_and_review_finding
 * (quality-recording-2.1). Restores the pre-migration shape (both tables and
 * the verification enum dropped), seeds a PullRequest and a PrFinding, runs
 * the exact shipped SQL, then asserts the tables exist, the existing rows read
 * back unchanged, new rows can be written, and the pass key is unique.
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
  "20261212000000_add_reviewer_outcome_and_review_finding",
  "migration.sql",
);

const PREFIX = "rptm-";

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

async function reviewTables(prisma: PrismaClient): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema()
       AND table_name IN ('ReviewerOutcome', 'ReviewFinding')
     ORDER BY table_name;`,
  );
  return rows.map((r) => r.table_name);
}

/** Puts the database back in the pre-migration shape. */
async function dropReviewTables(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "ReviewFinding";`);
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "ReviewerOutcome";`);
  await prisma.$executeRawUnsafe(
    `DROP TYPE IF EXISTS "ReviewFindingVerification";`,
  );
}

async function clear(prisma: PrismaClient): Promise<void> {
  if ((await reviewTables(prisma)).length === 2) {
    await prisma.$executeRawUnsafe(
      `DELETE FROM "ReviewFinding" WHERE "prRecordId" LIKE '${PREFIX}%';`,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM "ReviewerOutcome" WHERE "prRecordId" LIKE '${PREFIX}%';`,
    );
  }
  await prisma.$executeRawUnsafe(
    `DELETE FROM "PrFinding" WHERE "prRecordId" LIKE '${PREFIX}%';`,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM "PullRequest" WHERE "id" LIKE '${PREFIX}%';`,
  );
}

async function seedPr(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","reviewState","reviewCycles","updatedAt")
     VALUES ('${PREFIX}pr','acct-rptm','org/repo', 9811, 'posted', 2, now());`,
  );
}

describeOrSkip(
  "reviewer outcome / review finding migration (integration)",
  () => {
    let prisma: PrismaClient;

    beforeEach(async () => {
      prisma = createPrismaClient(TEST_DB as string);
      await clear(prisma);
      await dropReviewTables(prisma);
    });

    afterEach(async () => {
      // Leave the post-migration shape for sibling suites sharing TEST_DB.
      if ((await reviewTables(prisma)).length === 0) await runMigration(prisma);
      await clear(prisma);
      await prisma.$disconnect();
    });

    it("creates both tables", async () => {
      expect(await reviewTables(prisma)).toEqual([]);
      await runMigration(prisma);
      expect(await reviewTables(prisma)).toEqual([
        "ReviewFinding",
        "ReviewerOutcome",
      ]);
    });

    it("leaves existing PR and findings-ledger rows unchanged", async () => {
      await seedPr(prisma);
      await prisma.$executeRawUnsafe(
        `INSERT INTO "PrFinding" ("id","prRecordId","ref","disposition","source","evidence","at")
       VALUES ('${PREFIX}f','${PREFIX}pr','src/a.ts:1','rejected','patch','not a bug','2026-12-01T00:00:00.000Z');`,
      );

      await runMigration(prisma);

      const pr = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: `${PREFIX}pr` },
      });
      expect(pr.reviewState).toBe("posted");
      expect(pr.reviewCycles).toBe(2);
      const finding = await prisma.prFinding.findUniqueOrThrow({
        where: { id: `${PREFIX}f` },
      });
      expect(finding).toMatchObject({
        ref: "src/a.ts:1",
        disposition: "rejected",
        source: "patch",
      });
    });

    it("accepts new rows and rejects a second outcome for the same reviewer and pass", async () => {
      await seedPr(prisma);
      await runMigration(prisma);

      const outcome = {
        accountId: "acct-rptm",
        prRecordId: `${PREFIX}pr`,
        repo: "org/repo",
        passKey: "commit:abc",
        commitSha: "abc",
        reviewerType: "shipwright:code-reviewer",
        model: "opus",
        returnedCount: 0,
        survivedCount: 0,
        postedCount: 0,
        verdict: "APPROVE",
        totalFindings: 0,
      };
      await prisma.reviewerOutcome.create({ data: outcome });
      await expect(
        (async () => prisma.reviewerOutcome.create({ data: outcome }))(),
      ).rejects.toThrow();

      const finding = await prisma.reviewFinding.create({
        data: {
          accountId: "acct-rptm",
          prRecordId: `${PREFIX}pr`,
          repo: "org/repo",
          passKey: "commit:abc",
          commitSha: "abc",
          position: 0,
          reviewers: ["a:one", "b:two"],
          verification: "unverified",
          posted: false,
          title: "Something",
        },
      });
      expect(finding.reviewers).toEqual(["a:one", "b:two"]);
      expect(finding.file).toBeNull();
      expect(finding.line).toBeNull();
      expect(finding.commentId).toBeNull();
    });
  },
);
