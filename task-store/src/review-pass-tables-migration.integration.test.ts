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

/** Later additive migration on ReviewerOutcome (quality-recording-6.1). */
const COLUMN_MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261212050000_add_review_outcome_github_review_id",
  "migration.sql",
);

/** Later additive migration on ReviewFinding (review-sibling-repos-2.1). */
const ORIGINAL_TEXT_MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261216000000_add_review_finding_original_text",
  "migration.sql",
);

/** Later additive migration on both review-pass tables (review-siblings-safe-rollout-1.2). */
const SIBLING_USAGE_MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261218000000_add_review_sibling_usage",
  "migration.sql",
);

/** Later additive migration on ReviewFinding (one-shot-evidence-1.1). */
const SEVERITY_MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261219000000_add_review_finding_severity_category_confidence",
  "migration.sql",
);

/** Later additive migration on ReviewFinding (one-shot-evidence-2.1). */
const THREAD_ID_MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261219010000_add_review_finding_thread_id",
  "migration.sql",
);

/** Later additive migration (one-shot-evidence-6.1); only its ReviewerOutcome statement applies here. */
const RUN_STAMP_MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261219020000_add_run_stamp",
  "migration.sql",
);

/** Later additive migration on ReviewFinding (one-shot-evidence-7.1). */
const CRITERIA_COVERAGE_MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261219030000_add_review_finding_criteria_coverage",
  "migration.sql",
);

const PREFIX = "rptm-";

function statementsOf(path: string): string[] {
  return readFileSync(path, "utf8")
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

/** Runs the table migration, then the column migrations that build on it. */
async function runMigration(prisma: PrismaClient): Promise<void> {
  for (const statement of [
    ...statementsOf(MIGRATION_SQL_PATH),
    ...statementsOf(COLUMN_MIGRATION_SQL_PATH),
    ...statementsOf(ORIGINAL_TEXT_MIGRATION_SQL_PATH),
    ...statementsOf(SIBLING_USAGE_MIGRATION_SQL_PATH),
    ...statementsOf(SEVERITY_MIGRATION_SQL_PATH),
    ...statementsOf(THREAD_ID_MIGRATION_SQL_PATH),
    ...statementsOf(RUN_STAMP_MIGRATION_SQL_PATH).filter((s) =>
      s.includes('"ReviewerOutcome"'),
    ),
    ...statementsOf(CRITERIA_COVERAGE_MIGRATION_SQL_PATH),
  ]) {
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

    describe("githubReviewId column (quality-recording-6.1)", () => {
      async function hasColumn(): Promise<boolean> {
        const rows = await prisma.$queryRawUnsafe<unknown[]>(
          `SELECT 1 FROM information_schema.columns
           WHERE table_schema = current_schema()
             AND table_name = 'ReviewerOutcome' AND column_name = 'githubReviewId';`,
        );
        return rows.length > 0;
      }

      it("adds a nullable column; existing rows read back with null and are otherwise unchanged", async () => {
        await seedPr(prisma);
        await runMigration(prisma);
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "ReviewerOutcome" DROP COLUMN IF EXISTS "githubReviewId";`,
        );
        await prisma.$executeRawUnsafe(
          `INSERT INTO "ReviewerOutcome" ("id","accountId","prRecordId","repo","passKey","commitSha","reviewerType","returnedCount","survivedCount","postedCount","verdict","totalFindings")
           VALUES ('${PREFIX}o','acct-rptm','${PREFIX}pr','org/repo','commit:abc','abc','a:one',2,1,1,'COMMENT',1);`,
        );
        expect(await hasColumn()).toBe(false);

        for (const statement of statementsOf(COLUMN_MIGRATION_SQL_PATH)) {
          await prisma.$executeRawUnsafe(statement);
        }

        expect(await hasColumn()).toBe(true);
        const row = await prisma.reviewerOutcome.findUniqueOrThrow({
          where: { id: `${PREFIX}o` },
        });
        expect(row.githubReviewId).toBeNull();
        expect(row).toMatchObject({
          passKey: "commit:abc",
          returnedCount: 2,
          verdict: "COMMENT",
        });
      });
    });

    describe("sibling usage columns (review-siblings-safe-rollout-1.2)", () => {
      const OUTCOME_COLUMNS = [
        "siblingMode",
        "siblingsOffered",
        "privateScanStatus",
        "privateScanReason",
        "privateScanMs",
        "siblingsOpened",
      ];
      const FINDING_COLUMNS = ["advisory", "siblingsRelied"];

      async function columnsOf(table: string): Promise<string[]> {
        const rows = await prisma.$queryRawUnsafe<
          Array<{ column_name: string }>
        >(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = '${table}';`,
        );
        return rows.map((r) => r.column_name);
      }

      it("existing rows read back with empty lists, advisory false and null for the rest", async () => {
        await seedPr(prisma);
        await runMigration(prisma);
        for (const column of OUTCOME_COLUMNS) {
          await prisma.$executeRawUnsafe(
            `ALTER TABLE "ReviewerOutcome" DROP COLUMN IF EXISTS "${column}";`,
          );
        }
        for (const column of FINDING_COLUMNS) {
          await prisma.$executeRawUnsafe(
            `ALTER TABLE "ReviewFinding" DROP COLUMN IF EXISTS "${column}";`,
          );
        }
        await prisma.$executeRawUnsafe(
          `INSERT INTO "ReviewerOutcome" ("id","accountId","prRecordId","repo","passKey","commitSha","reviewerType","returnedCount","survivedCount","postedCount","verdict","totalFindings")
           VALUES ('${PREFIX}o','acct-rptm','${PREFIX}pr','org/repo','commit:abc','abc','a:one',2,1,1,'COMMENT',1);`,
        );
        await prisma.$executeRawUnsafe(
          `INSERT INTO "ReviewFinding" ("id","accountId","prRecordId","repo","passKey","commitSha","position","reviewers","verification","posted","title")
           VALUES ('${PREFIX}rf','acct-rptm','${PREFIX}pr','org/repo','commit:abc','abc',0,ARRAY['a:one'],'unverified',true,'Something');`,
        );
        const outcomeBefore = await columnsOf("ReviewerOutcome");
        const findingBefore = await columnsOf("ReviewFinding");
        for (const column of OUTCOME_COLUMNS) {
          expect(outcomeBefore).not.toContain(column);
        }
        for (const column of FINDING_COLUMNS) {
          expect(findingBefore).not.toContain(column);
        }

        for (const statement of statementsOf(
          SIBLING_USAGE_MIGRATION_SQL_PATH,
        )) {
          await prisma.$executeRawUnsafe(statement);
        }

        // Read raw column values: Prisma reads a NULL list back as [], which
        // would hide a dropped DEFAULT ARRAY[]::TEXT[].
        const [outcome] = await prisma.$queryRawUnsafe<
          Array<Record<string, unknown>>
        >(`SELECT * FROM "ReviewerOutcome" WHERE "id" = '${PREFIX}o';`);
        expect(outcome).toMatchObject({
          siblingsOffered: [],
          siblingsOpened: [],
          siblingMode: null,
          privateScanStatus: null,
          privateScanReason: null,
          privateScanMs: null,
          passKey: "commit:abc",
          returnedCount: 2,
          verdict: "COMMENT",
        });

        const [finding] = await prisma.$queryRawUnsafe<
          Array<Record<string, unknown>>
        >(`SELECT * FROM "ReviewFinding" WHERE "id" = '${PREFIX}rf';`);
        expect(finding).toMatchObject({
          advisory: false,
          siblingsRelied: [],
          reviewers: ["a:one"],
          posted: true,
          title: "Something",
        });

        // The typed client reads the old rows too.
        const typed = await prisma.reviewerOutcome.findUniqueOrThrow({
          where: { id: `${PREFIX}o` },
        });
        expect(typed.siblingsOffered).toEqual([]);
      });
    });
  },
);
