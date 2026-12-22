/**
 * task-store/src/review-finding-summary-service.integration.test.ts
 *
 * Grouped review-finding counts against a real Postgres DB: severity and
 * category per ISO week, null severity as `not recorded`, one count per
 * reviewer, the verification mapping, and account / repo scoping.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { ReviewFindingSummaryService } from "./review-finding-summary-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCT_A = "acct-rfs-a";
const ACCT_B = "acct-rfs-b";
const REPO_1 = "org/rfs-one";
const REPO_2 = "org/rfs-two";
const OF_A = { agentId: "agent-test", accountId: ACCT_A, repos: null } as const;

// Monday 2026-12-07 is the start of the week of Wed 2026-12-09 and Sun 2026-12-13;
// Mon 2026-12-14 starts the next week.
const WED = new Date("2026-12-09T10:00:00.000Z");
const SUN = new Date("2026-12-13T23:59:00.000Z");
const NEXT_MON = new Date("2026-12-14T00:00:00.000Z");

describeOrSkip("ReviewFindingSummaryService (integration)", () => {
  let prisma: PrismaClient;
  let service: ReviewFindingSummaryService;
  let prs: Record<string, string>;
  let position = 0;

  async function resetTables() {
    await prisma.reviewFinding.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
  }

  async function pr(accountId: string, repo: string, prNumber: number) {
    const row = await prisma.pullRequest.create({
      data: { accountId, repo, prNumber },
    });
    prs[`${accountId}|${repo}`] = row.id;
  }

  async function finding(
    accountId: string,
    repo: string,
    createdAt: Date,
    over: {
      severity?: string | null;
      category?: string | null;
      reviewers?: string[];
      verification?: "verified" | "dropped" | "unverified";
      posted?: boolean;
    } = {},
  ) {
    position += 1;
    return prisma.reviewFinding.create({
      data: {
        accountId,
        repo,
        prRecordId: prs[`${accountId}|${repo}`] as string,
        passKey: "commit:abc",
        position,
        reviewers: over.reviewers ?? ["code"],
        verification: over.verification ?? "verified",
        posted: over.posted ?? true,
        title: "finding",
        createdAt,
        severity: over.severity ?? null,
        category: over.category ?? null,
      },
    });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new ReviewFindingSummaryService(prisma);
    prs = {};
    position = 0;
    await resetTables();
    await pr(ACCT_A, REPO_1, 1);
    await pr(ACCT_A, REPO_2, 2);
    await pr(ACCT_B, REPO_1, 3);
  });

  afterEach(async () => {
    await resetTables();
    await prisma.$disconnect();
  });

  it("counts severity and category per ISO week (Monday start)", async () => {
    await finding(ACCT_A, REPO_1, WED, {
      severity: "important",
      category: "bug",
    });
    await finding(ACCT_A, REPO_1, SUN, {
      severity: "important",
      category: "bug",
    });
    await finding(ACCT_A, REPO_1, SUN, {
      severity: "suggestion",
      category: "style",
    });
    await finding(ACCT_A, REPO_1, NEXT_MON, {
      severity: "important",
      category: "bug",
    });
    const res = await service.summary(OF_A, {
      groupBy: ["severity", "category"],
      bucket: "week",
    });
    expect(res.total).toBe(4);
    expect(res.groups).toEqual([
      {
        key: { severity: "important", category: "bug" },
        bucket: "2026-12-07",
        count: 2,
      },
      {
        key: { severity: "suggestion", category: "style" },
        bucket: "2026-12-07",
        count: 1,
      },
      {
        key: { severity: "important", category: "bug" },
        bucket: "2026-12-14",
        count: 1,
      },
    ]);
  });

  it("counts per UTC day with bucket=day", async () => {
    // Two findings on Wed and one on Sun: one ISO week, but two days.
    await finding(ACCT_A, REPO_1, WED);
    await finding(ACCT_A, REPO_1, new Date("2026-12-09T23:00:00.000Z"));
    await finding(ACCT_A, REPO_1, SUN);
    const res = await service.summary(OF_A, { groupBy: [], bucket: "day" });
    expect(res.total).toBe(3);
    expect(res.groups).toEqual([
      { key: {}, bucket: "2026-12-09", count: 2 },
      { key: {}, bucket: "2026-12-13", count: 1 },
    ]);
  });

  it("groups null severity under `not recorded`", async () => {
    await finding(ACCT_A, REPO_1, WED, { severity: null });
    await finding(ACCT_A, REPO_1, WED, { severity: null });
    await finding(ACCT_A, REPO_1, WED, { severity: "critical" });
    const res = await service.summary(OF_A, { groupBy: ["severity"] });
    expect(res.groups).toEqual([
      { key: { severity: "critical" }, count: 1 },
      { key: { severity: "not recorded" }, count: 2 },
    ]);
  });

  it("counts a multi-reviewer finding once per reviewer; empty is `not recorded`", async () => {
    await finding(ACCT_A, REPO_1, WED, { reviewers: ["code", "security"] });
    await finding(ACCT_A, REPO_1, WED, { reviewers: ["code"] });
    await finding(ACCT_A, REPO_1, WED, { reviewers: [] });
    const res = await service.summary(OF_A, { groupBy: ["reviewer"] });
    expect(res.total).toBe(3);
    expect(res.groups).toEqual([
      { key: { reviewer: "code" }, count: 2 },
      { key: { reviewer: "not recorded" }, count: 1 },
      { key: { reviewer: "security" }, count: 1 },
    ]);
  });

  it("derives the verification dimension from posted and verification", async () => {
    await finding(ACCT_A, REPO_1, WED, { posted: true });
    await finding(ACCT_A, REPO_1, WED, {
      posted: false,
      verification: "dropped",
    });
    await finding(ACCT_A, REPO_1, WED, {
      posted: false,
      verification: "verified",
    });
    await finding(ACCT_A, REPO_1, WED, {
      posted: false,
      verification: "unverified",
    });
    const res = await service.summary(OF_A, { groupBy: ["verification"] });
    expect(res.groups.map((g) => [g.key.verification, g.count])).toEqual([
      ["dropped", 1],
      ["posted", 1],
      ["unverified", 1],
      ["verified, not posted", 1],
    ]);
  });

  it("narrows by repo, window and scope, never crossing accounts", async () => {
    await finding(ACCT_A, REPO_1, WED, { severity: "critical" });
    await finding(ACCT_A, REPO_2, WED, { severity: "critical" });
    await finding(ACCT_A, REPO_1, NEXT_MON, { severity: "critical" });
    await finding(ACCT_B, REPO_1, WED, { severity: "critical" });

    const byRepo = await service.summary(OF_A, { groupBy: ["repo"] });
    expect(byRepo.groups.map((g) => [g.key.repo, g.count])).toEqual([
      [REPO_1, 2],
      [REPO_2, 1],
    ]);
    const one = await service.summary(OF_A, {
      groupBy: ["severity"],
      repo: REPO_1,
    });
    expect(one.groups[0]?.count).toBe(2);
    const win = await service.summary(OF_A, {
      groupBy: ["severity"],
      from: "2026-12-14T00:00:00.000Z",
    });
    expect(win.total).toBe(1);
    // `to` is an exclusive upper bound: the finding exactly at NEXT_MON is out.
    const until = await service.summary(OF_A, {
      groupBy: ["severity"],
      to: "2026-12-14T00:00:00.000Z",
    });
    expect(until.total).toBe(2);
    const justAfter = await service.summary(OF_A, {
      groupBy: ["severity"],
      to: "2026-12-14T00:00:00.001Z",
    });
    expect(justAfter.total).toBe(3);

    // An agent scoped to REPO_2 sees only that repo, whatever repo it asks for.
    const agentScope = {
      agentId: "agent-test",
      accountId: ACCT_A,
      repos: [REPO_2],
    };
    expect(
      (await service.summary(agentScope, { groupBy: ["severity"] })).total,
    ).toBe(1);
    expect(
      (
        await service.summary(agentScope, {
          groupBy: ["severity"],
          repo: REPO_1,
        })
      ).total,
    ).toBe(0);
    expect(
      (
        await service.summary(
          { agentId: "agent-test", accountId: ACCT_A, repos: [] },
          { groupBy: ["severity"] },
        )
      ).total,
    ).toBe(0);
    // The empty no-access sentinel matches nothing.
    expect(
      (
        await service.summary(
          { agentId: "agent-test", accountId: "", repos: null },
          { groupBy: ["severity"] },
        )
      ).total,
    ).toBe(0);
  });
});
