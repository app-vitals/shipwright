/**
 * task-store/src/review-pass-summary-service.integration.test.ts
 *
 * The review-pass summary (metrics-quality-tab 4.3) against a real Postgres
 * DB: six counts per reviewer type in one call, a finding shared by two
 * reviewers, a reviewer with no findings, account scoping and the range.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { ReviewPassService } from "./review-pass-service.ts";
import { ReviewPassSummaryService } from "./review-pass-summary-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCOUNT_A = "acct-rps-a";
const ACCOUNT_B = "acct-rps-b";
const CODE = "shipwright:code-reviewer";
const SECURITY = "example:security-reviewer";
const TESTS = "example:test-reviewer";

const OF_A = { accountId: ACCOUNT_A, repos: null } as const;
const ALL = { accountId: null, repos: null } as const;

async function resetTables(prisma: PrismaClient): Promise<void> {
  await prisma.reviewFinding.deleteMany();
  await prisma.reviewerOutcome.deleteMany();
  await prisma.pullRequest.deleteMany();
}

const finding = (reviewers: string[], title: string) => ({
  reviewers,
  verification: "verified" as const,
  posted: true,
  title,
});

describeOrSkip("ReviewPassSummaryService (integration)", () => {
  let prisma: PrismaClient;
  let passes: ReviewPassService;
  let service: ReviewPassSummaryService;

  async function pr(accountId: string, prNumber: number, repo = "org/one") {
    const row = await prisma.pullRequest.create({
      data: { accountId, repo, prNumber },
    });
    return row.id;
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    passes = new ReviewPassService(prisma);
    service = new ReviewPassSummaryService(prisma);
    await resetTables(prisma);
  });

  afterEach(async () => {
    await resetTables(prisma);
    await prisma.$disconnect();
  });

  async function seedMain() {
    const a1 = await pr(ACCOUNT_A, 1);
    await passes.record(a1, {
      commitSha: "s1",
      verdict: "COMMENT",
      totalFindings: 3,
      outcomes: [
        {
          reviewerType: CODE,
          returnedCount: 3,
          survivedCount: 2,
          postedCount: 2,
        },
        {
          reviewerType: SECURITY,
          returnedCount: 2,
          survivedCount: 1,
          postedCount: 1,
        },
        {
          reviewerType: TESTS,
          returnedCount: 0,
          survivedCount: 0,
          postedCount: 0,
        },
      ],
      findings: [
        finding([CODE, SECURITY], "shared"),
        finding([CODE], "code only 1"),
        finding([SECURITY], "security only"),
        finding([CODE], "code only 2"),
      ],
    });
    // second pass on the same PR, a new commit: a new pass
    await passes.record(a1, {
      commitSha: "s2",
      verdict: "APPROVE",
      totalFindings: 0,
      outcomes: [
        {
          reviewerType: CODE,
          returnedCount: 0,
          survivedCount: 0,
          postedCount: 0,
        },
      ],
      findings: [],
    });
    return a1;
  }

  it("returns the six counts per reviewer type, a shared finding is also-raised for both and alone for neither", async () => {
    await seedMain();
    const { reviewers } = await service.summary(OF_A, {});
    const by = Object.fromEntries(reviewers.map((r) => [r.reviewerType, r]));
    expect(by[CODE]).toEqual({
      reviewerType: CODE,
      passes: 2,
      returned: 3,
      survived: 2,
      posted: 2,
      caughtAlone: 2,
      alsoRaised: 1,
    });
    expect(by[SECURITY]).toEqual({
      reviewerType: SECURITY,
      passes: 1,
      returned: 2,
      survived: 1,
      posted: 1,
      caughtAlone: 1,
      alsoRaised: 1,
    });
  });

  it("lists a reviewer with no findings with zeros, ordered by type", async () => {
    await seedMain();
    const { reviewers } = await service.summary(OF_A, {});
    expect(reviewers.map((r) => r.reviewerType)).toEqual([
      SECURITY,
      TESTS,
      CODE,
    ]);
    expect(reviewers[1]).toEqual({
      reviewerType: TESTS,
      passes: 1,
      returned: 0,
      survived: 0,
      posted: 0,
      caughtAlone: 0,
      alsoRaised: 0,
    });
  });

  it("scopes to the caller's account", async () => {
    await seedMain();
    const b = await pr(ACCOUNT_B, 1);
    await passes.record(b, {
      commitSha: "b1",
      verdict: "COMMENT",
      totalFindings: 1,
      outcomes: [
        {
          reviewerType: CODE,
          returnedCount: 9,
          survivedCount: 9,
          postedCount: 9,
        },
        {
          reviewerType: "other:only-b",
          returnedCount: 1,
          survivedCount: 1,
          postedCount: 1,
        },
      ],
      findings: [finding(["other:only-b", CODE], "b shared")],
    });
    const mine = await service.summary(OF_A, {});
    expect(mine.reviewers.map((r) => r.reviewerType)).toEqual([
      SECURITY,
      TESTS,
      CODE,
    ]);
    expect(mine.reviewers[2]?.returned).toBe(3);
    expect(mine.reviewers[2]?.alsoRaised).toBe(1);
    const theirs = await service.summary(
      { accountId: ACCOUNT_B, repos: null },
      {},
    );
    expect(theirs.reviewers.map((r) => r.reviewerType)).toEqual([
      "other:only-b",
      CODE,
    ]);
    expect(theirs.reviewers[1]?.returned).toBe(9);
    const all = await service.summary(ALL, {});
    expect(all.reviewers.find((r) => r.reviewerType === CODE)?.returned).toBe(
      12,
    );
    const none = await service.summary({ accountId: "", repos: null }, {});
    expect(none.reviewers).toEqual([]);
  });

  it("restricts to the agent's repos and the repo filter", async () => {
    await seedMain();
    expect(
      (await service.summary({ accountId: ACCOUNT_A, repos: [] }, {}))
        .reviewers,
    ).toEqual([]);
    expect(
      (await service.summary({ accountId: ACCOUNT_A, repos: ["org/two"] }, {}))
        .reviewers,
    ).toEqual([]);
    expect(
      (
        await service.summary(
          { accountId: ACCOUNT_A, repos: ["org/one"] },
          { repo: "org/two" },
        )
      ).reviewers,
    ).toEqual([]);
    expect(
      (
        await service.summary(
          { accountId: ACCOUNT_A, repos: ["org/one"] },
          { repo: "org/one" },
        )
      ).reviewers,
    ).toHaveLength(3);
  });

  it("filters on the range: since inclusive, until exclusive", async () => {
    await seedMain();
    await prisma.reviewerOutcome.updateMany({
      where: { passKey: "commit:s2" },
      data: { createdAt: new Date("2026-11-01T00:00:00Z") },
    });
    await prisma.reviewerOutcome.updateMany({
      where: { passKey: "commit:s1" },
      data: { createdAt: new Date("2026-12-05T00:00:00Z") },
    });
    await prisma.reviewFinding.updateMany({
      data: { createdAt: new Date("2026-12-05T00:00:00Z") },
    });
    const inRange = await service.summary(OF_A, {
      since: "2026-12-01T00:00:00Z",
      until: "2026-12-10T00:00:00Z",
    });
    expect(inRange.reviewers.find((r) => r.reviewerType === CODE)?.passes).toBe(
      1,
    );
    const edge = await service.summary(OF_A, { until: "2026-12-05T00:00:00Z" });
    expect(edge.reviewers.map((r) => r.reviewerType)).toEqual([CODE]);
    expect(edge.reviewers[0]?.caughtAlone).toBe(0);
  });
});
