/**
 * task-store/src/normalize-task-priority-migration.integration.test.ts
 *
 * Migration test for 20261205000000_normalize_task_priority: runs the exact
 * shipped SQL against seeded Task rows and asserts the low|medium|high
 * mapping, including the open test-* override.
 *
 * Seed values are the distinct live values reported for Task.priority (NULL,
 * '3', critical, high, low, medium, normal, urgent). Live DB verification was
 * not available when this was written.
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
  "20261205000000_normalize_task_priority",
  "migration.sql",
);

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

async function seed(
  prisma: PrismaClient,
  id: string,
  priority: string | null,
  status = "pending",
): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Task" ("accountId","id","title","status","priority","updatedAt")
     VALUES ('default', $1, 't', $2::"TaskStatus", $3, now());`,
    id,
    status,
    priority,
  );
}

async function priorityOf(prisma: PrismaClient, id: string) {
  return (await prisma.task.findUniqueOrThrow({ where: { id } })).priority;
}

describeOrSkip("normalize Task.priority migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.task.deleteMany({ where: { id: { startsWith: "npm-" } } });
    await prisma.task.deleteMany({
      where: { id: { startsWith: "test-npm-" } },
    });
  });

  afterEach(async () => {
    await prisma.task.deleteMany({ where: { id: { startsWith: "npm-" } } });
    await prisma.task.deleteMany({
      where: { id: { startsWith: "test-npm-" } },
    });
    await prisma.$disconnect();
  });

  it("maps every known live value to low|medium|high", async () => {
    const cases: Array<[string, string | null, string]> = [
      ["npm-null", null, "medium"],
      ["npm-3", "3", "medium"],
      ["npm-critical", "critical", "high"],
      ["npm-high", "high", "high"],
      ["npm-low", "low", "low"],
      ["npm-medium", "medium", "medium"],
      ["npm-normal", "normal", "medium"],
      ["npm-urgent", "urgent", "high"],
    ];
    for (const [id, value] of cases) await seed(prisma, id, value);

    await runMigration(prisma);

    for (const [id, , expected] of cases) {
      expect(await priorityOf(prisma, id)).toBe(expected);
    }
  });

  it("forces open test-* tasks to medium but leaves closed test-* tasks on the general mapping", async () => {
    await seed(prisma, "test-npm-open-high", "urgent", "pending");
    await seed(prisma, "test-npm-open-low", "low", "in_progress");
    await seed(prisma, "test-npm-pr-open", "high", "pr_open");
    await seed(prisma, "test-npm-merged", "urgent", "merged");
    await seed(prisma, "test-npm-cancelled", "low", "cancelled");

    await runMigration(prisma);

    expect(await priorityOf(prisma, "test-npm-open-high")).toBe("medium");
    expect(await priorityOf(prisma, "test-npm-open-low")).toBe("medium");
    expect(await priorityOf(prisma, "test-npm-pr-open")).toBe("medium");
    expect(await priorityOf(prisma, "test-npm-merged")).toBe("high");
    expect(await priorityOf(prisma, "test-npm-cancelled")).toBe("low");
  });

  it("is idempotent", async () => {
    await seed(prisma, "npm-idem", "urgent");
    await runMigration(prisma);
    await runMigration(prisma);
    expect(await priorityOf(prisma, "npm-idem")).toBe("high");
  });
});
