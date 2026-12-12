/**
 * task-store/src/block-episode-service.integration.test.ts
 *
 * Real-database tests for the block-episode service and its migration
 * (pipeline-friction 1.2). Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
 * skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { episodeAction } from "./block-episode.ts";
import {
  BlockEpisodeService,
  episodeDurationMs,
} from "./block-episode-service.ts";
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
    "20261212030000_add_block_episode",
    "migration.sql",
  ),
  "utf8",
);

describe("add_block_episode migration SQL", () => {
  it("is additive only: creates the new table and enums, touches nothing else", () => {
    const code = SQL.split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(code).not.toMatch(/DROP|DELETE|UPDATE|ALTER TABLE|RENAME|TRUNCATE/i);
    expect(code).toContain('CREATE TABLE "BlockEpisode"');
    expect(code).toContain('CREATE TYPE "BlockSubjectKind"');
    expect(code).toContain('CREATE TYPE "BlockEpisodeEndedBy"');
    expect(code).toContain('"accountId" TEXT NOT NULL,');
    expect(code).not.toMatch(/"accountId" TEXT NOT NULL DEFAULT/);
    const created = code.match(/CREATE TABLE "([^"]+)"/g) ?? [];
    expect(created).toEqual(['CREATE TABLE "BlockEpisode"']);
  });
});

const MAIN_RED_A = "main_red: main @ abc1234 is failing build, test";

describeOrSkip("BlockEpisodeService (integration)", () => {
  let prisma: PrismaClient;
  let svc: BlockEpisodeService;
  const base = { accountId: DEFAULT_ACCOUNT_ID, repo: "org/r", hitl: false };

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    svc = new BlockEpisodeService(prisma);
    await prisma.blockEpisode.deleteMany();
  });
  afterEach(async () => {
    await prisma.blockEpisode.deleteMany();
    await prisma.$disconnect();
  });

  it("opens an episode with derived code, resolver and open end", async () => {
    const e = await svc.open({
      ...base,
      subjectKind: "task",
      subjectId: "T-1",
      reasonText: "gate: review missing x",
      hitl: true,
      at: new Date("2026-01-01T00:00:00Z"),
    });
    expect(e.reasonCode).toBe("gate");
    expect(e.resolver).toBe("human");
    expect(e.hitl).toBe(true);
    expect(e.endTime).toBeNull();
    expect(e.endedBy).toBeNull();
    expect(e.groupKey).toBeNull();
  });

  it("stores an explicit unseeded code with resolver unknown", async () => {
    const e = await svc.open({
      ...base,
      subjectKind: "task",
      subjectId: "T-2",
      reasonText: "x",
      reasonCode: "custom_code",
    });
    expect([e.reasonCode, e.resolver]).toEqual(["custom_code", "unknown"]);
  });

  it("close sets end and endedBy; duration is computed", async () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    await svc.open({
      ...base,
      subjectKind: "task",
      subjectId: "T-1",
      reasonText: "x",
      at: t0,
    });
    const n = await svc.close(
      base.accountId,
      "task",
      "T-1",
      "human",
      new Date(t0.getTime() + 60_000),
    );
    expect(n).toBe(1);
    const [e] = await svc.listForSubject(base.accountId, "task", "T-1");
    expect(e?.endedBy).toBe("human");
    expect(episodeDurationMs(e as never)).toBe(60_000);
  });

  it("re-blocking after a close opens a second episode", async () => {
    await svc.open({
      ...base,
      subjectKind: "pull_request",
      subjectId: "p1",
      reasonText: "x",
    });
    await svc.close(base.accountId, "pull_request", "p1", "auto");
    await svc.open({
      ...base,
      subjectKind: "pull_request",
      subjectId: "p1",
      reasonText: "y",
    });
    const all = await svc.listForSubject(base.accountId, "pull_request", "p1");
    expect(all.length).toBe(2);
    expect(all.map((e) => e.endedBy)).toEqual(["auto", null]);
  });

  it("a replayed open while one is open does not add a second", async () => {
    await svc.open({
      ...base,
      subjectKind: "task",
      subjectId: "T-3",
      reasonText: "x",
    });
    await svc.open({
      ...base,
      subjectKind: "task",
      subjectId: "T-3",
      reasonText: "x",
    });
    expect(
      (await svc.listForSubject(base.accountId, "task", "T-3")).length,
    ).toBe(1);
  });

  it("two PRs blocked by the same main_red base commit and check share a group key", async () => {
    const a = await svc.open({
      ...base,
      subjectKind: "pull_request",
      subjectId: "p1",
      reasonText: MAIN_RED_A,
    });
    const b = await svc.open({
      ...base,
      subjectKind: "pull_request",
      subjectId: "p2",
      reasonText: MAIN_RED_A,
    });
    const c = await svc.open({
      ...base,
      subjectKind: "pull_request",
      subjectId: "p3",
      reasonText: "main_red: main @ def5678 is failing build, test",
    });
    expect(a.groupKey).not.toBeNull();
    expect(a.groupKey).toBe(b.groupKey as string);
    expect(c.groupKey).not.toBe(a.groupKey as string);
    expect(a.checkName).toBe("build, test");
    expect(
      await prisma.blockEpisode.count({ where: { groupKey: a.groupKey } }),
    ).toBe(2);
  });

  it("closing a record that was blocked before the migration (no episode) is a no-op", async () => {
    await expect(
      svc.close(base.accountId, "task", "T-old", "auto"),
    ).resolves.toBe(0);
    expect(await prisma.blockEpisode.count()).toBe(0);
  });

  it("a later update to a record blocked before the migration does not fail", async () => {
    const act = episodeAction(
      { status: "blocked" },
      { status: "pending" },
      "unblock",
      "someone@example.com",
    );
    expect(act).toEqual({ action: "close", endedBy: "human" });
    if (act.action !== "close") throw new Error("expected close");
    await expect(
      svc.close(base.accountId, "task", "T-pre", act.endedBy),
    ).resolves.toBe(0);
    const e = await svc.open({
      ...base,
      subjectKind: "task",
      subjectId: "T-pre",
      reasonText: "x",
    });
    expect(e.endTime).toBeNull();
  });

  it("the migration leaves existing tables readable and the new table empty", async () => {
    expect(await prisma.blockEpisode.count()).toBe(0);
    expect(await prisma.task.count()).toBeGreaterThanOrEqual(0);
    expect(await prisma.pullRequest.count()).toBeGreaterThanOrEqual(0);
  });

  it("is scoped by account", async () => {
    await svc.open({
      ...base,
      subjectKind: "task",
      subjectId: "T-9",
      reasonText: "x",
    });
    expect(await svc.close("other-account", "task", "T-9", "auto")).toBe(0);
    expect(await svc.findOpen(base.accountId, "task", "T-9")).not.toBeNull();
  });

  it("rejects an insert with no accountId (required, no default)", async () => {
    await expect(
      (async () =>
        prisma.$executeRawUnsafe(
          `INSERT INTO "BlockEpisode" ("id","subjectKind","subjectId","repo","reasonCode","resolver","hitl","startTime")
         VALUES ('x','task','t','org/r','none','unknown',false, now())`,
        ))(),
    ).rejects.toThrow();
  });
});
