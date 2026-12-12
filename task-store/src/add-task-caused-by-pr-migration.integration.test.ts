/**
 * task-store/src/add-task-caused-by-pr-migration.integration.test.ts
 *
 * Migration-safety test for 20261212050000_add_task_caused_by_pr
 * (quality-recording 7.1): one additive nullable column, so rows written
 * before the migration read back NULL and ordinary task writes are unchanged.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SQL = readFileSync(
  join(
    import.meta.dir,
    "..",
    "prisma",
    "migrations",
    "20261212050000_add_task_caused_by_pr",
    "migration.sql",
  ),
  "utf8",
);

describe("add_task_caused_by_pr migration SQL", () => {
  it("is additive only: one nullable column, no drops, no NOT NULL, no defaults", () => {
    const code = SQL.split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(code).not.toMatch(/DROP|NOT NULL|DEFAULT|DELETE|UPDATE/i);
    expect(code).toContain('ALTER TABLE "Task" ADD COLUMN "causedByPr" TEXT');
  });
});

describeOrSkip("add_task_caused_by_pr migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
  });
  afterEach(async () => {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.$disconnect();
  });

  it("a row inserted without the column reads back NULL and keeps its other fields", async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Task" ("id","accountId","title","status","pr","repo","updatedAt")
       VALUES ('cbp-old','${DEFAULT_ACCOUNT_ID}','old','pending',7,'org/r', now())`,
    );
    const t = await prisma.task.findUniqueOrThrow({ where: { id: "cbp-old" } });
    expect(t.causedByPr).toBeNull();
    expect(t.pr).toBe(7);
    expect(t.repo).toBe("org/r");
    expect(t.title).toBe("old");
  });

  it("existing task writes without causedByPr are unchanged", async () => {
    const t = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "cbp-new",
        title: "n",
        status: "pending",
      },
    });
    expect(t.causedByPr).toBeNull();
    const u = await prisma.task.update({
      where: { id: "cbp-new" },
      data: { title: "n2" },
    });
    expect(u.title).toBe("n2");
    expect(u.causedByPr).toBeNull();
  });
});
