/**
 * task-store/src/add-plan-document-stamp-migration.integration.test.ts
 *
 * Migration-safety test for 20261212020000_add_plan_document_stamp
 * (quality-recording 4.1): additive nullable columns, so rows written before
 * the migration read back as NULL, and ranBy accepts only the three values.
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
    "20261212020000_add_plan_document_stamp",
    "migration.sql",
  ),
  "utf8",
);

describe("add_plan_document_stamp migration SQL", () => {
  it("is additive only: no drops, no NOT NULL, no defaults", () => {
    const code = SQL.split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(code).not.toMatch(/DROP|NOT NULL|DEFAULT|DELETE|UPDATE/i);
    expect(code).toContain('ADD COLUMN "pluginVersion" TEXT');
    expect(code).toContain('ADD COLUMN "model" TEXT');
    expect(code).toContain('ADD COLUMN "ranBy" "PlanDocumentRanBy"');
  });
});

describeOrSkip("add_plan_document_stamp migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.planDocument.deleteMany();
  });
  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("a row inserted without the stamp columns reads back NULL", async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PlanDocument" ("id","accountId","session","kind","number","repo","path","updatedAt")
       VALUES ('stamp-old','${DEFAULT_ACCOUNT_ID}','old','plan',1,'org/r','planning/old/PLAN.md', now())`,
    );
    const d = await prisma.planDocument.findUniqueOrThrow({
      where: { id: "stamp-old" },
    });
    expect([d.pluginVersion, d.model, d.ranBy]).toEqual([null, null, null]);
  });

  it("ranBy accepts exactly the three who-ran-it values", async () => {
    for (const [i, ranBy] of [
      "person",
      "agent_with_person",
      "agent_autonomous",
    ].entries()) {
      const d = await prisma.planDocument.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          session: "s",
          kind: "spec",
          number: i + 1,
          repo: "org/r",
          path: `planning/s/SPEC-000${i + 1}.md`,
          ranBy: ranBy as never,
        },
      });
      expect(d.ranBy).toBe(ranBy as never);
    }
    await expect(
      (async () =>
        prisma.$executeRawUnsafe(
          `UPDATE "PlanDocument" SET "ranBy" = 'robot' WHERE "session" = 's'`,
        ))(),
    ).rejects.toThrow();
  });
});
