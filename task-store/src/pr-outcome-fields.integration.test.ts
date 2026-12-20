/**
 * task-store/src/pr-outcome-fields.integration.test.ts
 *
 * quality-recording 8.2: the derived outcome fields (mainGreen, held,
 * strictPerfect, coverageLinesDelta) on PR reads, against a real Postgres DB
 * with an injected clock.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { parseFields } from "./lib/fields-projection.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { PR_FIELDS_SPEC } from "./routes/prs.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/ofields";
const MERGED_AT = "2026-01-01T00:00:00.000Z";
const BEFORE_30D = new Date("2026-01-30T00:00:00.000Z");
const AFTER_30D = new Date("2026-01-31T00:00:01.000Z");

describeOrSkip("PR outcome fields (integration)", () => {
  let prisma: PrismaClient;

  const svc = (now: Date) => new PullRequestService(prisma, FixedClock(now));

  async function seedPr(prNumber: number, extra: object = {}) {
    return prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: REPO,
        prNumber,
        origin: "shipwright",
        state: "merged",
        mergedAt: MERGED_AT,
        verdictOutcome: "perfect",
        ciBaseRed: false,
        ciCheckedAt: MERGED_AT,
        humanChangeRequests: 0,
        ...extra,
      },
    });
  }

  async function snapshot(
    commitSha: string,
    linesCovered: number,
    measuredAt: string,
    branch = "trunk",
  ) {
    return prisma.coverageSnapshot.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: REPO,
        branch,
        commitSha,
        linesCovered,
        linesTotal: 100,
        linesPct: linesCovered,
        tool: "lcov",
        measuredAt: new Date(measuredAt),
      },
    });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.coverageSnapshot.deleteMany({ where: { repo: REPO } });
    await prisma.ciCheckResult.deleteMany({ where: { repo: REPO } });
    await prisma.taskEvent.deleteMany({ where: { task: { repo: REPO } } });
    await prisma.task.deleteMany({ where: { repo: REPO } });
    await prisma.task.deleteMany({
      where: { causedByPr: { startsWith: `${REPO}#` } },
    });
    await prisma.pullRequestEvent.deleteMany({
      where: { pullRequest: { repo: REPO } },
    });
    await prisma.pullRequest.deleteMany({ where: { repo: REPO } });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("strictPerfect is null before 30 days and true after", async () => {
    const pr = await seedPr(1);
    const before = await svc(BEFORE_30D).get(SYSTEM_PRINCIPAL, pr.id, {
      withOutcomeFields: true,
    });
    expect(before).toMatchObject({
      mainGreen: "pass",
      held: null,
      strictPerfect: null,
    });
    const after = await svc(AFTER_30D).get(SYSTEM_PRINCIPAL, pr.id, {
      withOutcomeFields: true,
    });
    expect(after).toMatchObject({
      mainGreen: "pass",
      held: true,
      strictPerfect: true,
    });
  });

  it("a linked defect reads held false and strictPerfect false", async () => {
    const pr = await seedPr(2);
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "defect",
        status: "pending",
        causedByPr: `${REPO}#2`,
      },
    });
    const read = await svc(AFTER_30D).get(SYSTEM_PRINCIPAL, pr.id, {
      withOutcomeFields: true,
    });
    expect(read).toMatchObject({ held: false, strictPerfect: false });
  });

  it("a pre-merge CI failure counts as friction", async () => {
    const pr = await seedPr(3);
    await prisma.ciCheckResult.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        prRecordId: pr.id,
        repo: REPO,
        commitSha: "c3",
        workflowName: "ci",
        phase: "pre_merge",
        firstConclusion: "failure",
        finalConclusion: "success",
        attemptCount: 2,
      },
    });
    const read = await svc(AFTER_30D).get(SYSTEM_PRINCIPAL, pr.id, {
      withOutcomeFields: true,
    });
    expect(read).toMatchObject({ held: true, strictPerfect: false });
  });

  it("a non-Shipwright PR reads all four fields as null", async () => {
    const pr = await seedPr(4, { origin: "human", verdictOutcome: null });
    const read = await svc(AFTER_30D).get(SYSTEM_PRINCIPAL, pr.id, {
      withOutcomeFields: true,
      withCoverage: true,
    });
    expect(read).toMatchObject({
      mainGreen: null,
      held: null,
      strictPerfect: null,
      coverageLinesDelta: null,
    });
  });

  it("single read computes coverageLinesDelta from snapshot rows", async () => {
    const pr = await seedPr(5);
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "t5",
        status: "merged",
        repo: REPO,
        pr: 5,
        mergeCommit: "merge5",
      },
    });
    await snapshot("old", 70, "2025-12-01T00:00:00.000Z");
    await snapshot("prior", 80, "2025-12-20T00:00:00.000Z");
    // a feature-branch snapshot that must not be picked as the baseline
    await snapshot("feat", 10, "2025-12-31T00:00:00.000Z", "feat/x");
    await snapshot("merge5", 85.5, MERGED_AT);
    // a later default-branch snapshot must not be picked either
    await snapshot("later", 99, "2026-01-02T00:00:00.000Z");
    const read = await svc(AFTER_30D).get(SYSTEM_PRINCIPAL, pr.id, {
      withOutcomeFields: true,
      withCoverage: true,
    });
    expect(read?.coverageLinesDelta).toBeCloseTo(5.5, 5);
  });

  it("coverageLinesDelta is null with no earlier snapshot or no merge snapshot", async () => {
    const pr = await seedPr(6);
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "t6",
        status: "merged",
        repo: REPO,
        pr: 6,
        mergeCommit: "merge6",
      },
    });
    const none = await svc(AFTER_30D).get(SYSTEM_PRINCIPAL, pr.id, {
      withOutcomeFields: true,
      withCoverage: true,
    });
    expect(none?.coverageLinesDelta).toBeNull();
    await snapshot("merge6", 85, MERGED_AT);
    const noPrior = await svc(AFTER_30D).get(SYSTEM_PRINCIPAL, pr.id, {
      withOutcomeFields: true,
      withCoverage: true,
    });
    expect(noPrior?.coverageLinesDelta).toBeNull();
  });

  it("list reads return the three list-safe fields and null coverage", async () => {
    await seedPr(7);
    await seedPr(8);
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "defect",
        status: "pending",
        causedByPr: `${REPO}#8`,
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "t7",
        status: "merged",
        repo: REPO,
        pr: 7,
        mergeCommit: "merge7",
      },
    });
    await snapshot("p", 50, "2025-12-01T00:00:00.000Z");
    await snapshot("merge7", 60, MERGED_AT);
    const { prs } = await svc(AFTER_30D).list(SYSTEM_PRINCIPAL, {
      repo: REPO,
      withOutcomeFields: true,
    });
    const by = new Map(prs.map((p) => [p.prNumber, p]));
    expect(by.get(7)).toMatchObject({
      mainGreen: "pass",
      held: true,
      strictPerfect: true,
      coverageLinesDelta: null,
    });
    expect(by.get(8)).toMatchObject({ held: false, strictPerfect: false });
  });
  describe("strictPerfect under ?fields projection", () => {
    const project = (names: string, now: Date = AFTER_30D) =>
      svc(now).list(SYSTEM_PRINCIPAL, {
        repo: REPO,
        fields: parseFields(names, PR_FIELDS_SPEC),
      });
    const byNumber = (prs: { prNumber?: number }[]) =>
      new Map(prs.map((p) => [p.prNumber, p as Record<string, unknown>]));

    it("derives pass, miss and unknown with the injected clock", async () => {
      await seedPr(21); // perfect, no friction -> true
      await seedPr(22, { verdictOutcome: "missed" }); // -> false
      await seedPr(23, { ciCheckedAt: null }); // CI unknown -> null
      const { prs } = await project("prNumber,strictPerfect");
      const by = byNumber(prs);
      expect(by.get(21)?.strictPerfect).toBe(true);
      expect(by.get(22)?.strictPerfect).toBe(false);
      expect(by.get(23)?.strictPerfect).toBeNull();
    });

    it("reads inside the 30-day window as unknown for a held-pending PR", async () => {
      await seedPr(24);
      const after = byNumber((await project("prNumber,strictPerfect")).prs);
      const before = byNumber(
        (await project("prNumber,strictPerfect", BEFORE_30D)).prs,
      );
      expect(after.get(24)?.strictPerfect).toBe(true);
      expect(before.get(24)?.strictPerfect).toBeNull();
    });

    it("counts a linked defect as a miss", async () => {
      await seedPr(25);
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "defect",
          status: "pending",
          causedByPr: `${REPO}#25`,
        },
      });
      const { prs } = await project("prNumber,strictPerfect");
      expect(byNumber(prs).get(25)?.strictPerfect).toBe(false);
    });

    it("does not add the field or the other derived fields when not requested", async () => {
      await seedPr(26);
      const { prs } = await project("prNumber");
      expect(prs[0]).not.toHaveProperty("strictPerfect");
      expect(prs[0]).not.toHaveProperty("linkedDefects");
      expect(prs[0]).not.toHaveProperty("mainGreen");
    });
  });
});
