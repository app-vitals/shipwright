/**
 * task-store/src/drop-account-id-defaults-migration.integration.test.ts
 *
 * Migration test for 20261209000000_drop_account_id_defaults
 * (account-consistency-7.3): every account-scoped model loses its
 * `DEFAULT 'default'` on accountId. Restores the pre-migration shape (the
 * default back on), seeds rows that pick up the old default, runs the exact
 * shipped SQL, then asserts that an insert without an account fails at the
 * database and the pre-existing rows still read back unchanged.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const DROP_ACCOUNT_ID_DEFAULTS_MIGRATION =
  "20261209000000_drop_account_id_defaults";

const MIGRATION_SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  DROP_ACCOUNT_ID_DEFAULTS_MIGRATION,
  "migration.sql",
);

const ACCOUNT_SCOPED_TABLES = [
  "Task",
  "PullRequest",
  "VerificationCheck",
  "CoverageSnapshot",
  "ReadinessSnapshot",
  "RepoCronRun",
  "PatrolFinding",
  "Session",
  "PlanDocument",
  "SystemCronDefinition",
  "SystemCronTrigger",
] as const;

const PREFIX = "dad-";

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

/** Puts the pre-migration column default back on every table. */
async function restoreDefaults(prisma: PrismaClient): Promise<void> {
  for (const table of ACCOUNT_SCOPED_TABLES) {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "${table}" ALTER COLUMN "accountId" SET DEFAULT 'default';`,
    );
  }
}

async function clear(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    `DELETE FROM "TaskEvent" WHERE "taskId" LIKE '${PREFIX}%';`,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM "Task" WHERE "id" LIKE '${PREFIX}%';`,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM "PullRequest" WHERE "id" LIKE '${PREFIX}%';`,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM "Session" WHERE "slug" LIKE '${PREFIX}%';`,
  );
}

async function columnDefaults(
  prisma: PrismaClient,
): Promise<Record<string, string | null>> {
  const rows = await prisma.$queryRawUnsafe<
    Array<{ table_name: string; column_default: string | null }>
  >(
    `SELECT table_name, column_default FROM information_schema.columns
     WHERE table_schema = current_schema() AND column_name = 'accountId'
       AND table_name = ANY($1::text[]);`,
    [...ACCOUNT_SCOPED_TABLES],
  );
  return Object.fromEntries(rows.map((r) => [r.table_name, r.column_default]));
}

describeOrSkip("drop accountId defaults migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear(prisma);
    await restoreDefaults(prisma);
  });

  afterEach(async () => {
    // Leave the post-migration shape for sibling suites sharing TEST_DB.
    await runMigration(prisma);
    await clear(prisma);
    await prisma.$disconnect();
  });

  it("removes the accountId default from all eleven account-scoped tables", async () => {
    const before = await columnDefaults(prisma);
    for (const table of ACCOUNT_SCOPED_TABLES) {
      expect(before[table], table).toContain("'default'");
    }

    await runMigration(prisma);

    const after = await columnDefaults(prisma);
    expect(Object.keys(after).sort()).toEqual(
      [...ACCOUNT_SCOPED_TABLES].sort(),
    );
    for (const table of ACCOUNT_SCOPED_TABLES) {
      expect(after[table], table).toBeNull();
    }
  });

  it("rejects an insert with no accountId at the database", async () => {
    await runMigration(prisma);

    await expect(
      (async () =>
        prisma.$executeRawUnsafe(
          `INSERT INTO "Task" ("id","title","status","repo","updatedAt")
           VALUES ('${PREFIX}t-new','new','pending','org/repo', now());`,
        ))(),
    ).rejects.toThrow(/accountId/);
    await expect(
      (async () =>
        prisma.$executeRawUnsafe(
          `INSERT INTO "PullRequest" ("id","repo","prNumber","updatedAt")
           VALUES ('${PREFIX}pr-new','org/repo', 9701, now());`,
        ))(),
    ).rejects.toThrow(/accountId/);
    await expect(
      (async () =>
        prisma.$executeRawUnsafe(
          `INSERT INTO "Session" ("slug","updatedAt") VALUES ('${PREFIX}s-new', now());`,
        ))(),
    ).rejects.toThrow(/accountId/);

    // An explicit account still inserts.
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Task" ("id","accountId","title","status","repo","updatedAt")
       VALUES ('${PREFIX}t-explicit','acc-explicit','new','pending','org/repo', now());`,
    );
    const explicit = await prisma.task.findUniqueOrThrow({
      where: { id: `${PREFIX}t-explicit` },
    });
    expect(explicit.accountId).toBe("acc-explicit");
  });

  it("leaves rows written under the old default unchanged", async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Task" ("id","title","status","repo","updatedAt")
       VALUES ('${PREFIX}t-old','old','pending','org/repo', now());`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PullRequest" ("id","repo","prNumber","updatedAt")
       VALUES ('${PREFIX}pr-old','org/repo', 9702, now());`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Session" ("slug","updatedAt") VALUES ('${PREFIX}s-old', now());`,
    );

    await runMigration(prisma);

    const task = await prisma.task.findUniqueOrThrow({
      where: { id: `${PREFIX}t-old` },
    });
    expect(task.accountId).toBe("default");
    expect(task.title).toBe("old");
    const pr = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: `${PREFIX}pr-old` },
    });
    expect(pr.accountId).toBe("default");
    expect(pr.prNumber).toBe(9702);
    const session = await prisma.session.findFirstOrThrow({
      where: { slug: `${PREFIX}s-old` },
    });
    expect(session.accountId).toBe("default");
  });

  it("is idempotent", async () => {
    await runMigration(prisma);
    await runMigration(prisma);
    const after = await columnDefaults(prisma);
    for (const table of ACCOUNT_SCOPED_TABLES) {
      expect(after[table], table).toBeNull();
    }
  });
});
