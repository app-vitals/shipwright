/**
 * task-store/src/block-episode-reason-source-migration.integration.test.ts
 *
 * Migration-safety test for 20270102000000_add_block_episode_reason_source: two
 * additive nullable columns on BlockEpisode, so rows written before the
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
    "20270102000000_add_block_episode_reason_source",
    "migration.sql",
  ),
  "utf8",
);

describe("add_block_episode_reason_source migration SQL", () => {
  it("is additive only: no drops, no NOT NULL, no defaults", () => {
    const code = SQL.split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(code).not.toMatch(/DROP|NOT NULL|DEFAULT|DELETE|UPDATE/i);
    expect(code).toContain('ALTER TABLE "BlockEpisode" ADD COLUMN');
    expect(code).toContain('"reasonSource" TEXT');
    expect(code).toContain('"startedMethod" TEXT');
  });
});

describeOrSkip(
  "add_block_episode_reason_source migration (integration)",
  () => {
    let prisma: PrismaClient;
    beforeEach(async () => {
      prisma = createPrismaClient(TEST_DB as string);
      await prisma.blockEpisode.deleteMany();
    });
    afterEach(async () => {
      await prisma.blockEpisode.deleteMany();
      await prisma.$disconnect();
    });

    it("a row written without the new columns reads back NULL", async () => {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "BlockEpisode" ("id","accountId","subjectKind","subjectId","repo","reasonCode","resolver","hitl","startTime")
       VALUES ('old-1','${DEFAULT_ACCOUNT_ID}','task','t','org/r','none','unknown',false, now())`,
      );
      const e = await prisma.blockEpisode.findUniqueOrThrow({
        where: { id: "old-1" },
      });
      expect([e.reasonSource, e.startedMethod]).toEqual([null, null]);
    });
  },
);
