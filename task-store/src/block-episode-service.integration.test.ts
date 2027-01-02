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
import { type ReasonCategory, resolverFor } from "./reason-code.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const byPatch = {
  endedBy: "auto",
  method: "patch",
  actor: "agent-1",
} as const;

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
      { endedBy: "human", method: "unblock", actor: "dev@example.com" },
      new Date(t0.getTime() + 60_000),
    );
    expect(n).toBe(1);
    const [e] = await svc.listForSubject(base.accountId, "task", "T-1");
    expect(e?.endedBy).toBe("human");
    expect([e?.endedMethod, e?.endedActor]).toEqual([
      "unblock",
      "dev@example.com",
    ]);
    expect(episodeDurationMs(e as never)).toBe(60_000);
  });

  it("re-blocking after a close opens a second episode", async () => {
    await svc.open({
      ...base,
      subjectKind: "pull_request",
      subjectId: "p1",
      reasonText: "x",
    });
    await svc.close(base.accountId, "pull_request", "p1", byPatch);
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
      svc.close(base.accountId, "task", "T-old", byPatch),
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
      svc.close(base.accountId, "task", "T-pre", {
        endedBy: act.endedBy,
        method: "unblock",
        actor: null,
      }),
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
    expect(await svc.close("other-account", "task", "T-9", byPatch)).toBe(0);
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

// ─── Reads: list + summary (pipeline-friction 3.1) ────────────────────────────

const T0 = new Date("2026-02-01T00:00:00Z");
const MIN = 60_000;
const ACCT_B = "acct-other";

describeOrSkip("BlockEpisodeService reads (integration)", () => {
  let prisma: PrismaClient;
  let svc: BlockEpisodeService;
  const now = new Date(T0.getTime() + 100 * MIN);

  /** Seed one episode; `mins` closes it after that many minutes, null leaves it open. */
  async function seed(o: {
    subjectId: string;
    reasonText: string;
    mins: number | null;
    accountId?: string;
    repo?: string;
    hitl?: boolean;
    startMin?: number;
    reasonCode?: string;
    subjectKind?: "task" | "pull_request";
  }) {
    const accountId = o.accountId ?? DEFAULT_ACCOUNT_ID;
    const at = new Date(T0.getTime() + (o.startMin ?? 0) * MIN);
    const writer = new BlockEpisodeService(prisma);
    await writer.open({
      accountId,
      subjectKind: o.subjectKind ?? "task",
      subjectId: o.subjectId,
      repo: o.repo ?? "org/r",
      reasonText: o.reasonText,
      reasonCode: o.reasonCode,
      hitl: o.hitl ?? false,
      at,
    });
    if (o.mins !== null) {
      await writer.close(
        accountId,
        "task",
        o.subjectId,
        byPatch,
        new Date(at.getTime() + o.mins * MIN),
      );
    }
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    svc = new BlockEpisodeService(prisma, { now: () => new Date(now) });
    await prisma.blockEpisode.deleteMany();
    // gate (human): 10, 20, 30, open since start (elapsed 100)
    await seed({ subjectId: "g1", reasonText: "gate: a", mins: 10 });
    await seed({ subjectId: "g2", reasonText: "gate: b", mins: 20 });
    await seed({ subjectId: "g3", reasonText: "gate: c", mins: 30 });
    await seed({ subjectId: "g4", reasonText: "gate: d", mins: null });
    // main_red (either): two share a group key, one other key
    await seed({ subjectId: "m1", reasonText: MAIN_RED_A, mins: 5 });
    await seed({ subjectId: "m2", reasonText: MAIN_RED_A, mins: 15 });
    await seed({
      subjectId: "m3",
      reasonText: "main_red: main @ def5678 is failing lint",
      mins: 25,
    });
    // explicit codes: automation / unknown buckets
    await seed({
      subjectId: "e1",
      reasonText: "x",
      reasonCode: "superseded",
      mins: 8,
    });
    await seed({
      subjectId: "u1",
      reasonText: "x",
      reasonCode: "weird",
      mins: 2,
    });
    // another account and another repo
    await seed({
      subjectId: "o1",
      reasonText: "gate: z",
      mins: 99,
      accountId: ACCT_B,
    });
    await seed({
      subjectId: "r1",
      reasonText: "gate: other repo",
      mins: 40,
      repo: "org/other",
      startMin: 200,
    });
  });
  afterEach(async () => {
    await prisma.blockEpisode.deleteMany();
    await prisma.$disconnect();
  });

  const scope = { agentId: null, accountId: DEFAULT_ACCOUNT_ID, repos: null };

  it("summary groups by reason code with counts, open count and durations", async () => {
    const s = await svc.summary({ repo: "org/r" }, scope);
    const gate = s.byReasonCode.find((g) => g.key === "gate");
    // durations: 10, 20, 30 min and open 100 min elapsed (injected clock)
    expect(gate).toEqual({
      key: "gate",
      category: "adherence",
      resolver: "human",
      episodes: 4,
      groupKeys: 0,
      open: 1,
      totalDurationMs: 160 * MIN,
      medianDurationMs: 25 * MIN,
      p90DurationMs: 100 * MIN,
    });
    const mr = s.byReasonCode.find((g) => g.key === "main_red");
    expect(mr).toEqual({
      key: "main_red",
      category: "ci",
      resolver: "either",
      episodes: 3,
      groupKeys: 2,
      open: 0,
      totalDurationMs: 45 * MIN,
      medianDurationMs: 15 * MIN,
      p90DurationMs: 25 * MIN,
    });
  });

  it("summary merges several repos and respects the caller's repo scope", async () => {
    await seed({
      subjectId: "o1",
      reasonText: "gate: z",
      mins: 5,
      repo: "org/s",
    });
    await seed({
      subjectId: "o2",
      reasonText: "gate: z",
      mins: 5,
      repo: "org/t",
    });
    const gate = (s: Awaited<ReturnType<typeof svc.summary>>) =>
      s.byReasonCode.find((g) => g.key === "gate")?.episodes;
    expect(gate(await svc.summary({ repos: ["org/s", "org/t"] }, scope))).toBe(
      2,
    );
    expect(
      gate(await svc.summary({ repo: "org/s", repos: ["org/t"] }, scope)),
    ).toBe(2);
    const scoped = { ...scope, repos: ["org/s"] };
    expect(gate(await svc.summary({ repos: ["org/s", "org/t"] }, scoped))).toBe(
      1,
    );
    expect(
      (await svc.summary({ repos: ["org/t"] }, scoped)).byReasonCode,
    ).toEqual([]);
  });

  it("summary by resolver reports either and unknown as their own buckets", async () => {
    const s = await svc.summary({ repo: "org/r" }, scope);
    const keys = s.byResolver.map((g) => g.key).sort();
    expect(keys).toEqual(["automation", "either", "human", "unknown"]);
    const by = Object.fromEntries(s.byResolver.map((g) => [g.key, g]));
    expect(by.human?.episodes).toBe(4);
    expect(by.automation?.episodes).toBe(1);
    expect(by.either?.episodes).toBe(3);
    expect(by.unknown?.episodes).toBe(1);
    expect(by.unknown?.totalDurationMs).toBe(2 * MIN);
  });

  it("each reason-code group carries the code's expected resolver", async () => {
    const s = await svc.summary({ repo: "org/r" }, scope);
    expect(s.byReasonCode.length).toBeGreaterThan(0);
    for (const g of s.byReasonCode) {
      expect(g.resolver).toBe(resolverFor(g.key));
    }
    expect(s.byReasonCode.find((g) => g.key === "gate")?.resolver).toBeDefined();
  });

  it("summary by endedBy reports counts and durations, with open ones apart", async () => {
    const s = await svc.summary({ repo: "org/r" }, scope);
    const by = Object.fromEntries(s.byEndedBy.map((g) => [g.key, g]));
    expect(Object.keys(by).sort()).toEqual(["auto", "open"]);
    expect([
      by.auto?.episodes,
      by.auto?.totalDurationMs,
      by.auto?.open,
    ]).toEqual([8, 115 * MIN, 0]);
    expect([
      by.open?.episodes,
      by.open?.totalDurationMs,
      by.open?.open,
    ]).toEqual([1, 100 * MIN, 1]);
  });

  it("open episodes use the injected clock", async () => {
    const later = new BlockEpisodeService(prisma, {
      now: () => new Date(now.getTime() + 10 * MIN),
    });
    const s = await later.summary({ repo: "org/r" }, scope);
    const gate = s.byReasonCode.find((g) => g.key === "gate");
    expect(gate?.totalDurationMs).toBe(170 * MIN);
    expect(gate?.p90DurationMs).toBe(110 * MIN);
  });

  it("summary honours the start-time window", async () => {
    const s = await svc.summary(
      { from: new Date(T0.getTime() + 150 * MIN) },
      scope,
    );
    expect(s.byReasonCode.map((g) => g.key)).toEqual(["gate"]);
    expect(s.byReasonCode[0]?.episodes).toBe(1);
  });

  it("summary counts how reasons arrived, within the filters", async () => {
    const writer = new BlockEpisodeService(prisma);
    const add = (
      subjectId: string,
      reasonSource: "sent" | "parsed" | "missing",
      startedMethod: string | null,
      repo = "org/src",
      subjectKind: "task" | "pull_request" = "task",
    ) =>
      writer.open({
        accountId: DEFAULT_ACCOUNT_ID,
        subjectKind,
        subjectId,
        repo,
        reasonText: reasonSource === "missing" ? null : "gate: a",
        hitl: false,
        reasonSource,
        startedMethod,
        at: T0,
      });
    await add("s1", "sent", "fail");
    await add("s2", "parsed", "update");
    await add("s3", "missing", "update");
    await add("s4", "missing", null);
    await add("s5", "missing", "patch", "org/src", "pull_request");
    await add("s6", "missing", "patch", "org/elsewhere");
    // Opened with no recorded source.
    await writer.open({
      accountId: DEFAULT_ACCOUNT_ID,
      subjectKind: "task",
      subjectId: "s7",
      repo: "org/src",
      reasonText: "gate: a",
      hitl: false,
      at: T0,
    });

    const all = await svc.summary({ repo: "org/src" }, scope);
    expect(all.reasonSources).toEqual({
      sent: 1,
      parsed: 1,
      missing: 3,
      notRecorded: 1,
      missingByMethod: [
        { method: "patch", episodes: 1 },
        { method: "unknown", episodes: 1 },
        { method: "update", episodes: 1 },
      ],
    });
    const tasks = await svc.summary(
      { repo: "org/src", subjectKind: "task" },
      scope,
    );
    expect(tasks.reasonSources.missing).toBe(2);
    const unnamed = await svc.summary(
      { repo: "org/src", category: "unnamed" },
      scope,
    );
    expect(unnamed.reasonSources).toMatchObject({
      sent: 0,
      parsed: 0,
      missing: 3,
      notRecorded: 0,
    });
    const later = await svc.summary(
      { repo: "org/src", from: new Date(T0.getTime() + MIN) },
      scope,
    );
    expect(later.reasonSources.missing).toBe(0);
    const none = await svc.summary({ repos: ["org/src"] }, { ...scope, repos: [] });
    expect(none.reasonSources).toEqual({
      sent: 0,
      parsed: 0,
      missing: 0,
      notRecorded: 0,
      missingByMethod: [],
    });
  });

  it("list narrows to one subject by subjectKind and subjectId", async () => {
    await seed({
      subjectId: "g1",
      reasonText: "gate: pr side",
      mins: null,
      subjectKind: "pull_request",
    });
    const rows = async (q: Parameters<BlockEpisodeService["list"]>[0]) =>
      (await svc.list(q, scope)).episodes.map((e) => [
        e.subjectKind,
        e.subjectId,
      ]);
    expect(await rows({ subjectKind: "task", subjectId: "g1" })).toEqual([
      ["task", "g1"],
    ]);
    expect(
      await rows({ subjectKind: "pull_request", subjectId: "g1" }),
    ).toEqual([["pull_request", "g1"]]);
    expect((await rows({ subjectId: "g1" })).length).toBe(2);
    expect(await rows({ subjectKind: "task", subjectId: "nope" })).toEqual([]);
    // Unfiltered list is unchanged by the new params existing.
    expect((await svc.list({}, scope)).total).toBe(11);
  });

  it("list returns only the caller's account and honours each filter", async () => {
    const all = await svc.list({}, scope);
    expect(all.total).toBe(10);
    expect(all.episodes.every((e) => e.accountId === DEFAULT_ACCOUNT_ID)).toBe(
      true,
    );
    const other = await svc.list(
      {},
      { agentId: null, accountId: ACCT_B, repos: null },
    );
    expect(other.episodes.map((e) => e.subjectId)).toEqual(["o1"]);

    const ids = async (q: Parameters<BlockEpisodeService["list"]>[0]) =>
      (await svc.list(q, scope)).episodes.map((e) => e.subjectId).sort();
    expect(await ids({ repo: "org/other" })).toEqual(["r1"]);
    expect(await ids({ reasonCode: "main_red" })).toEqual(["m1", "m2", "m3"]);
    expect(await ids({ resolver: "unknown" })).toEqual(["u1"]);
    expect(await ids({ state: "open" })).toEqual(["g4"]);
    expect((await ids({ state: "closed" })).length).toBe(9);
    expect(
      await ids({
        from: new Date(T0.getTime() + 100 * MIN),
        to: new Date(T0.getTime() + 300 * MIN),
      }),
    ).toEqual(["r1"]);
  });

  it("list reports elapsed duration for open rows and respects repo scope and limit", async () => {
    const open = (await svc.list({ state: "open" }, scope)).episodes[0];
    expect(open?.durationMs).toBe(100 * MIN);
    const limited = await svc.list({ limit: 2 }, scope);
    expect(limited.episodes.length).toBe(2);
    expect(limited.total).toBe(10);
    const scoped = await svc.list(
      {},
      {
        agentId: "test-agent",
        accountId: DEFAULT_ACCOUNT_ID,
        repos: ["org/other"],
      },
    );
    expect(scoped.episodes.map((e) => e.subjectId)).toEqual(["r1"]);
    const none = await svc.list(
      {},
      { agentId: "test-agent", accountId: DEFAULT_ACCOUNT_ID, repos: [] },
    );
    expect(none).toEqual({ episodes: [], total: 0, nextCursor: null });
  });

  it("list pages with a keyset cursor and ends with a null nextCursor", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await svc.list({ limit: 4, cursor }, scope);
      seen.push(...page.episodes.map((e) => e.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen.length).toBe(10);
    expect(new Set(seen).size).toBe(10);
    await expect(svc.list({ cursor: "not-a-cursor" }, scope)).rejects.toThrow();
  });
});

// ─── Reads re-read unclassified rows (block-reasons 1.2) ─────────────────────

describeOrSkip("BlockEpisodeService re-read and filters (integration)", () => {
  let prisma: PrismaClient;
  let svc: BlockEpisodeService;
  const scope = { agentId: null, accountId: DEFAULT_ACCOUNT_ID, repos: null };

  /**
   * Insert a row as stored, bypassing `open`, so the stored code and resolver
   * can be what an older writer left behind.
   */
  function insert(
    id: string,
    startMin: number,
    reasonCode: string,
    reasonText: string | null,
    resolver = "unknown",
  ) {
    return prisma.blockEpisode.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT_ID,
        subjectKind: "task",
        subjectId: id,
        repo: "org/r",
        reasonCode,
        reasonText,
        resolver,
        hitl: false,
        startTime: new Date(T0.getTime() + startMin * MIN),
      },
    });
  }

  const ids = async (q: Parameters<BlockEpisodeService["list"]>[0]) =>
    (await svc.list(q, scope)).episodes.map((e) => e.id);

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    svc = new BlockEpisodeService(prisma);
    await prisma.blockEpisode.deleteMany();
    // Stored unclassified, text now matches `requirements_not_met` (plan, human).
    await insert(
      "re-plan",
      1,
      "unclassified",
      "step failed: requirements_not_met",
    );
    // Stored unclassified, text still matches nothing.
    await insert("still-un", 2, "unclassified", "something odd happened");
    // Stored plan code whose stored resolver column is stale.
    await insert("stored-plan", 3, "invalid_task", "missing_branch", "unknown");
    await insert("ci", 4, "ci_flaky", "ci_flaky: e2e", "automation");
    await insert("custom", 5, "weird_code", "x", "human");
    await insert("blank", 6, "none", null);
    // A second re-read plan row, so paging crosses stored and re-read rows.
    await insert(
      "re-plan-2",
      7,
      "unclassified",
      "plan_source_not_found: planning/widgets is on no branch",
    );
  });
  afterEach(async () => {
    await prisma.blockEpisode.deleteMany();
    await prisma.$disconnect();
  });

  it("list returns the re-read code, resolver and category and leaves the row unchanged", async () => {
    const { episodes } = await svc.list({}, scope);
    const by = Object.fromEntries(
      episodes.map((e) => [e.id, [e.reasonCode, e.resolver, e.category]]),
    );
    expect(by).toEqual({
      "re-plan": ["requirements_not_met", "human", "plan"],
      "still-un": ["unclassified", "unknown", "unnamed"],
      "stored-plan": ["invalid_task", "either", "plan"],
      ci: ["ci_flaky", "automation", "ci"],
      custom: ["weird_code", "unknown", "unnamed"],
      blank: ["none", "unknown", "unnamed"],
      "re-plan-2": ["precondition_missing", "either", "plan"],
    });
    const row = await prisma.blockEpisode.findUniqueOrThrow({
      where: { id: "re-plan" },
    });
    expect([row.reasonCode, row.resolver]).toEqual(["unclassified", "unknown"]);
  });

  it("filters by category, reasonCode and resolver on the re-read values", async () => {
    expect(await ids({ category: "plan" })).toEqual([
      "re-plan-2",
      "stored-plan",
      "re-plan",
    ]);
    expect((await svc.list({ category: "plan" }, scope)).total).toBe(3);
    expect(await ids({ category: "unnamed" })).toEqual([
      "blank",
      "custom",
      "still-un",
    ]);
    expect(await ids({ reasonCode: "requirements_not_met" })).toEqual([
      "re-plan",
    ]);
    expect(await ids({ reasonCode: "unclassified" })).toEqual(["still-un"]);
    expect(await ids({ resolver: "human" })).toEqual(["re-plan"]);
    expect(await ids({ resolver: "either" })).toEqual([
      "re-plan-2",
      "stored-plan",
    ]);
    expect(await ids({ resolver: "unknown" })).toEqual([
      "blank",
      "custom",
      "still-un",
    ]);
  });

  it("combines filters, and an empty match is an empty page", async () => {
    expect(await ids({ category: "plan", resolver: "either" })).toEqual([
      "re-plan-2",
      "stored-plan",
    ]);
    expect(await ids({ category: "plan", state: "closed" })).toEqual([]);
    expect(await svc.list({ category: "merge" }, scope)).toEqual({
      episodes: [],
      total: 0,
      nextCursor: null,
    });
    expect(await ids({ resolver: "nobody" })).toEqual([]);
  });

  it("pages a filtered list with a stable total", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await svc.list(
        { category: "plan", limit: 1, cursor },
        scope,
      );
      expect(page.total).toBe(3);
      expect(page.episodes.length).toBe(1);
      seen.push(...page.episodes.map((e) => e.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor && seen.length < 10);
    expect(seen).toEqual(["re-plan-2", "stored-plan", "re-plan"]);
  });

  it("summary groups by the re-read values and carries category per reason code", async () => {
    const s = await svc.summary({}, scope);
    expect(
      Object.fromEntries(
        s.byReasonCode.map((g) => [g.key, [g.episodes, g.category]]),
      ),
    ).toEqual({
      requirements_not_met: [1, "plan"],
      precondition_missing: [1, "plan"],
      invalid_task: [1, "plan"],
      unclassified: [1, "unnamed"],
      ci_flaky: [1, "ci"],
      weird_code: [1, "unnamed"],
      none: [1, "unnamed"],
    });
    expect(
      Object.fromEntries(s.byResolver.map((g) => [g.key, g.episodes])),
    ).toEqual({ human: 1, either: 2, automation: 1, unknown: 3 });
    expect(s.byResolver[0]).not.toHaveProperty("category");
  });

  it("summary filters by category", async () => {
    const s = await svc.summary({ category: "plan" }, scope);
    expect(s.byReasonCode.map((g) => g.key).sort()).toEqual([
      "invalid_task",
      "precondition_missing",
      "requirements_not_met",
    ]);
    expect(
      Object.fromEntries(s.byResolver.map((g) => [g.key, g.episodes])),
    ).toEqual({ human: 1, either: 2 });
  });
});

// ─── Summary by category and week (block-reasons 4.1) ────────────────────────

describeOrSkip("BlockEpisodeService category and trend (integration)", () => {
  let prisma: PrismaClient;
  const now = new Date("2026-03-25T12:00:00Z");
  const scope = { agentId: null, accountId: DEFAULT_ACCOUNT_ID, repos: null };
  const HOUR = 60 * MIN;
  const summary = (
    q: Parameters<BlockEpisodeService["summary"]>[0] = {},
    clock = now,
  ) =>
    new BlockEpisodeService(prisma, { now: () => new Date(clock) }).summary(
      q,
      scope,
    );

  async function seed(
    subjectId: string,
    reasonText: string,
    start: string,
    mins: number | null,
    subjectKind: "task" | "pull_request" = "task",
  ) {
    const writer = new BlockEpisodeService(prisma);
    const at = new Date(start);
    await writer.open({
      accountId: DEFAULT_ACCOUNT_ID,
      subjectKind,
      subjectId,
      repo: "org/r",
      reasonText,
      hitl: false,
      at,
    });
    if (mins !== null) {
      await writer.close(
        DEFAULT_ACCOUNT_ID,
        subjectKind,
        subjectId,
        byPatch,
        new Date(at.getTime() + mins * MIN),
      );
    }
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.blockEpisode.deleteMany();
    // Sunday 18:00 in Los Angeles, already Monday in UTC: week of 02-23.
    await seed("a", "gate: a", "2026-03-02T02:00:00Z", 10);
    // DST starts Sunday 03-08. Sunday 23:59 PDT, then Monday 00:00 PDT.
    await seed("b", "gate: b", "2026-03-09T06:59:00Z", 20);
    await seed("c", MAIN_RED_A, "2026-03-09T07:00:00Z", 30, "pull_request");
    // A week with nothing (03-16), then an open episode in the current week.
    await seed("d", "gate: d", "2026-03-25T10:00:00Z", null);
  });
  afterEach(async () => {
    await prisma.blockEpisode.deleteMany();
    await prisma.$disconnect();
  });

  const week = (
    weekStart: string,
    ...categories: [ReasonCategory, number, number][]
  ) => ({
    weekStart,
    categories: categories.map(([category, episodes, totalDurationMs]) => ({
      category,
      episodes,
      totalDurationMs,
    })),
  });

  it("groups by category with counts and total time", async () => {
    const s = await summary();
    expect(
      s.byCategory.map((g) => [g.key, g.episodes, g.open, g.totalDurationMs]),
    ).toEqual([
      ["adherence", 3, 1, 150 * MIN],
      ["ci", 1, 0, 30 * MIN],
    ]);
  });

  it("buckets by Los Angeles Monday week, across DST, keeping empty weeks", async () => {
    expect((await summary()).trend).toEqual([
      week("2026-02-23", ["adherence", 1, 10 * MIN]),
      week("2026-03-02", ["adherence", 1, 20 * MIN]),
      week("2026-03-09", ["ci", 1, 30 * MIN]),
      week("2026-03-16"),
      week("2026-03-23", ["adherence", 1, 2 * HOUR]),
    ]);
  });

  it("counts an open episode to the injected clock, in its start week", async () => {
    const s = await summary({}, new Date("2026-03-30T10:00:00Z"));
    expect(s.trend.slice(-2)).toEqual([
      week("2026-03-23", ["adherence", 1, 120 * HOUR]),
      week("2026-03-30"),
    ]);
  });

  it("runs the window from `from` to `to`, and applies category and subjectKind", async () => {
    const window = await summary({
      from: new Date("2026-03-09T07:00:00Z"),
      to: new Date("2026-03-17T00:00:00Z"),
    });
    expect(window.trend).toEqual([
      week("2026-03-09", ["ci", 1, 30 * MIN]),
      week("2026-03-16"),
    ]);

    const ci = await summary({ category: "ci" });
    expect(ci.byCategory.map((g) => g.key)).toEqual(["ci"]);
    expect(ci.trend.map((w) => w.weekStart)).toEqual([
      "2026-03-09",
      "2026-03-16",
      "2026-03-23",
    ]);

    const prs = await summary({ subjectKind: "pull_request" });
    expect(prs.byCategory.map((g) => [g.key, g.episodes])).toEqual([["ci", 1]]);
    expect(prs.byReasonCode.map((g) => g.key)).toEqual(["main_red"]);
    expect(prs.trend[0]).toEqual(week("2026-03-09", ["ci", 1, 30 * MIN]));
  });

  it("has no trend without episodes unless `from` opens the window", async () => {
    expect((await summary({ category: "plan" })).trend).toEqual([]);
    expect(
      (
        await summary({
          category: "plan",
          from: new Date("2026-03-20T00:00:00Z"),
        })
      ).trend,
    ).toEqual([week("2026-03-16"), week("2026-03-23")]);
    expect(
      (await summary({ from: new Date("2026-04-01T00:00:00Z") })).trend,
    ).toEqual([]);
  });

  it("keeps only the latest 520 weeks of a very wide window", async () => {
    for (const from of ["0001-01-01", "1970-01-01"]) {
      const s = await summary({ from: new Date(from) });
      expect(s.trend).toHaveLength(520);
      expect(s.trend.at(-1)?.weekStart).toBe("2026-03-23");
      expect(s.byCategory.map((g) => g.episodes)).toEqual([3, 1]);
    }
  });

  it("ends a window that runs into the future at now", async () => {
    const s = await summary({ to: new Date("9999-01-01T00:00:00Z") });
    expect(s.trend.at(-1)?.weekStart).toBe("2026-03-23");
  });

  it("has no trend for a window before 1970", async () => {
    const s = await summary({
      from: new Date("0001-01-01T00:00:00Z"),
      to: new Date("0001-01-02T00:00:00Z"),
    });
    expect(s.trend).toEqual([]);
  });
});
