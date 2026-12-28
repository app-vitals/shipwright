/**
 * task-store/src/add-run-stamp-migration.integration.test.ts
 *
 * Migration-safety test for 20261219020000_add_run_stamp: additive nullable
 * columns on ReviewerOutcome, Task and PullRequest, so rows written before the
 * migration read back as NULL.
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
    "20261219020000_add_run_stamp",
    "migration.sql",
  ),
  "utf8",
);

describe("add_run_stamp migration SQL", () => {
  it("is additive only: no drops, no NOT NULL, no defaults", () => {
    const code = SQL.split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(code).not.toMatch(/DROP|NOT NULL|DEFAULT|DELETE|UPDATE/i);
    for (const col of [
      'ALTER TABLE "ReviewerOutcome" ADD COLUMN "pluginVersion" TEXT',
      '"stampModel" TEXT',
      'ALTER TABLE "Task" ADD COLUMN "pluginVersion" TEXT',
      'ALTER TABLE "PullRequest" ADD COLUMN "patchPluginVersion" TEXT',
      '"patchStampModel" TEXT',
    ]) {
      expect(code).toContain(col);
    }
  });
});

describeOrSkip("add_run_stamp migration (integration)", () => {
  let prisma: PrismaClient;
  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.reviewerOutcome.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequest.deleteMany();
  });
  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("rows inserted without the stamp columns read back NULL", async () => {
    await prisma.task.create({
      data: {
        id: "stamp-old",
        accountId: DEFAULT_ACCOUNT_ID,
        title: "t",
        status: "pending",
      },
    });
    const t = await prisma.task.findUniqueOrThrow({
      where: { id: "stamp-old" },
    });
    expect([t.pluginVersion, t.stampModel]).toEqual([null, null]);
    const pr = await prisma.pullRequest.create({
      data: { accountId: DEFAULT_ACCOUNT_ID, repo: "org/r", prNumber: 1 },
    });
    expect([pr.patchPluginVersion, pr.patchStampModel]).toEqual([null, null]);
  });
});
