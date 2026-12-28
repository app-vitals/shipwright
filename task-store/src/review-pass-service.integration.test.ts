import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
/**
 * task-store/src/review-pass-service.integration.test.ts
 *
 * ReviewPassService (quality-recording-2.1) against a real Postgres DB:
 *   - a multi-reviewer pass stores one outcome row per reviewer with type,
 *     model and the three counts; a reviewer with no findings stores 0/0/0
 *   - a single-reviewer pass stores exactly one outcome row
 *   - a finding raised by two reviewers is one row naming both; dropped and
 *     unverified states are stored as given
 *   - re-sending the same pass creates no duplicates (also when the two sends
 *     race); a new reviewed commit is a new pass; a cycle-keyed pass works
 *   - the write is one transaction: a failure part-way leaves the earlier
 *     copy of the pass untouched
 *   - rows carry the PR's account and repo; the existing findings ledger is
 *     not written
 *   - through the real app: POST then GET, and an agent token from another
 *     account gets 404 with nothing written
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import { NotFoundError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import type { ReviewPassInput } from "./review-pass.ts";
import { ReviewPassService } from "./review-pass-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/review-pass-repo";
const ACCOUNT_A = "acct-rp-a";
const ACCOUNT_B = "acct-rp-b";
const CODE = "shipwright:code-reviewer";
const SECURITY = "example:security-reviewer";
const TESTS = "example:test-reviewer";

async function resetTables(prisma: PrismaClient): Promise<void> {
  await prisma.reviewFinding.deleteMany();
  await prisma.reviewerOutcome.deleteMany();
  await prisma.pullRequestEvent.deleteMany();
  await prisma.prFinding.deleteMany();
  await prisma.pullRequest.deleteMany();
}

function multiReviewerPass(
  overrides: Partial<ReviewPassInput> = {},
): ReviewPassInput {
  return {
    commitSha: "sha-1",
    verdict: "COMMENT",
    totalFindings: 3,
    outcomes: [
      {
        reviewerType: CODE,
        model: "opus",
        returnedCount: 3,
        survivedCount: 2,
        postedCount: 2,
      },
      {
        reviewerType: SECURITY,
        model: "sonnet",
        returnedCount: 2,
        survivedCount: 1,
        postedCount: 1,
      },
      {
        reviewerType: TESTS,
        model: "sonnet",
        returnedCount: 0,
        survivedCount: 0,
        postedCount: 0,
      },
    ],
    findings: [
      {
        reviewers: [CODE, SECURITY],
        verification: "verified",
        posted: true,
        file: "src/auth.ts",
        line: 12,
        title: "Token compared with ==",
        commentId: "5001",
      },
      {
        reviewers: [CODE],
        verification: "verified",
        posted: true,
        file: "src/a.ts",
        line: 40,
        title: "Missing null check",
        commentId: "5002",
      },
      {
        reviewers: [CODE],
        verification: "dropped",
        posted: false,
        file: "src/b.ts",
        line: 7,
        title: "Unused import",
      },
    ],
    ...overrides,
  };
}

describeOrSkip("ReviewPassService (integration)", () => {
  let prisma: PrismaClient;
  let service: ReviewPassService;
  let prId: string;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new ReviewPassService(prisma);
    await resetTables(prisma);
    const pr = await prisma.pullRequest.create({
      data: { accountId: ACCOUNT_A, repo: REPO, prNumber: 41 },
    });
    prId = pr.id;
  });

  afterEach(async () => {
    await resetTables(prisma);
    await prisma.$disconnect();
  });

  it("stores one outcome row per reviewer with type, model and three counts", async () => {
    const { pass, created } = await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass(),
    );
    expect(created).toBe(true);

    const rows = await prisma.reviewerOutcome.findMany({
      where: { prRecordId: prId },
      orderBy: { reviewerType: "asc" },
    });
    expect(rows).toHaveLength(3);
    expect(
      rows.map((r) => [
        r.reviewerType,
        r.model,
        r.returnedCount,
        r.survivedCount,
        r.postedCount,
      ]),
    ).toEqual([
      [SECURITY, "sonnet", 2, 1, 1],
      [TESTS, "sonnet", 0, 0, 0],
      [CODE, "opus", 3, 2, 2],
    ]);
    for (const r of rows) {
      expect(r.verdict).toBe("COMMENT");
      expect(r.totalFindings).toBe(3);
      expect(r.passKey).toBe("commit:sha-1");
      expect(r.commitSha).toBe("sha-1");
      expect(r.accountId).toBe(ACCOUNT_A);
      expect(r.repo).toBe(REPO);
    }
    expect(pass.outcomes).toHaveLength(3);
    expect(pass.findings).toHaveLength(3);
  });

  it("stores a reviewer that returned nothing with all three counts 0", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
    const silent = await prisma.reviewerOutcome.findFirstOrThrow({
      where: { prRecordId: prId, reviewerType: TESTS },
    });
    expect(silent.returnedCount).toBe(0);
    expect(silent.survivedCount).toBe(0);
    expect(silent.postedCount).toBe(0);
  });

  it("a single-reviewer pass has exactly one outcome row", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, {
      commitSha: "sha-1",
      verdict: "APPROVE",
      totalFindings: 0,
      outcomes: [
        {
          reviewerType: CODE,
          model: "opus",
          returnedCount: 0,
          survivedCount: 0,
          postedCount: 0,
        },
      ],
      findings: [],
    });
    expect(
      await prisma.reviewerOutcome.count({ where: { prRecordId: prId } }),
    ).toBe(1);
    expect(
      await prisma.reviewFinding.count({ where: { prRecordId: prId } }),
    ).toBe(0);
  });

  it("stores a finding's originalText and reads it back; omitted reads back null", async () => {
    const base = multiReviewerPass();
    const withText = {
      ...base,
      findings: base.findings.map((f, i) =>
        i === 0 ? { ...f, originalText: "const token = 'abc' == input;" } : f,
      ),
    };
    const { pass } = await service.record(SYSTEM_PRINCIPAL, prId, withText);
    expect(pass.findings[0]?.originalText).toBe(
      "const token = 'abc' == input;",
    );
    expect(pass.findings[1]?.originalText).toBeNull();
    const [listed] = await service.list(SYSTEM_PRINCIPAL, prId);
    expect(listed?.findings.map((f) => f.originalText)).toEqual([
      "const token = 'abc' == input;",
      null,
      null,
    ]);
  });

  it("stores sibling usage: pass fields on every outcome row, reviewer and finding fields", async () => {
    const base = multiReviewerPass();
    const { pass } = await service.record(SYSTEM_PRINCIPAL, prId, {
      ...base,
      siblingMode: "available",
      siblingsOffered: ["org/sib-a", "org/sib-b"],
      privateScanStatus: "clean",
      privateScanReason: "no private names found",
      privateScanDurationMs: 840,
      outcomes: base.outcomes.map((o) =>
        o.reviewerType === CODE ? { ...o, siblingsOpened: ["org/sib-a"] } : o,
      ),
      findings: base.findings.map((f, i) =>
        i === 0 ? { ...f, advisory: true, siblingsRelied: ["org/sib-a"] } : f,
      ),
    });
    const rows = await prisma.reviewerOutcome.findMany({
      where: { prRecordId: prId },
    });
    for (const r of rows) {
      expect(r.siblingMode).toBe("available");
      expect(r.siblingsOffered).toEqual(["org/sib-a", "org/sib-b"]);
      expect(r.privateScanStatus).toBe("clean");
      expect(r.privateScanReason).toBe("no private names found");
      expect(r.privateScanMs).toBe(840);
    }
    expect(
      Object.fromEntries(rows.map((r) => [r.reviewerType, r.siblingsOpened])),
    ).toEqual({ [CODE]: ["org/sib-a"], [SECURITY]: [], [TESTS]: [] });
    expect(pass.siblingMode).toBe("available");
    expect(pass.siblingsOffered).toEqual(["org/sib-a", "org/sib-b"]);
    expect(pass.privateScanMs).toBe(840);
    const [listed] = await service.list(SYSTEM_PRINCIPAL, prId);
    expect(listed?.findings.map((f) => [f.advisory, f.siblingsRelied])).toEqual(
      [
        [true, ["org/sib-a"]],
        [false, []],
        [false, []],
      ],
    );
    expect(listed?.privateScanStatus).toBe("clean");
  });

  it("stores severity, category and confidence per finding and reads them back", async () => {
    const base = multiReviewerPass();
    await service.record(SYSTEM_PRINCIPAL, prId, {
      ...base,
      findings: base.findings.map((f, i) =>
        i === 0
          ? {
              ...f,
              severity: "critical" as const,
              category: "made-up-category",
              confidence: 91,
            }
          : i === 1
            ? {
                ...f,
                advisory: true,
                posted: false,
                severity: "suggestion" as const,
                category: "style",
                confidence: 40,
              }
            : f,
      ),
    });
    const [listed] = await service.list(SYSTEM_PRINCIPAL, prId);
    expect(
      listed?.findings.map((f) => [f.severity, f.category, f.confidence]),
    ).toEqual([
      ["critical", "made-up-category", 91],
      ["suggestion", "style", 40],
      [null, null, null],
    ]);
  });

  it("stores threadId per finding and reads it back; absent stores null", async () => {
    const base = multiReviewerPass();
    await service.record(SYSTEM_PRINCIPAL, prId, {
      ...base,
      findings: base.findings.map((f, i) =>
        i === 0 ? { ...f, threadId: "PRRT_kwDOabc123" } : f,
      ),
    });
    const [listed] = await service.list(SYSTEM_PRINCIPAL, prId);
    expect(listed?.findings.map((f) => f.threadId)).toEqual([
      "PRRT_kwDOabc123",
      null,
      null,
    ]);
  });

  it("stores criteriaCoverage per finding (including no_task) and reads it back", async () => {
    const base = multiReviewerPass();
    await service.record(SYSTEM_PRINCIPAL, prId, {
      ...base,
      findings: base.findings.map((f, i) =>
        i === 0
          ? { ...f, criteriaCoverage: "named" as const }
          : i === 1
            ? { ...f, criteriaCoverage: "no_task" as const }
            : f,
      ),
    });
    const [listed] = await service.list(SYSTEM_PRINCIPAL, prId);
    expect(listed?.findings.map((f) => f.criteriaCoverage)).toEqual([
      "named",
      "no_task",
      null,
    ]);
  });

  it("a pass without criteriaCoverage stores null", async () => {
    const { pass } = await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass(),
    );
    for (const f of pass.findings) expect(f.criteriaCoverage).toBeNull();
  });

  it("a pass without severity, category or confidence is accepted and stores nulls", async () => {
    const { pass } = await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass(),
    );
    for (const f of pass.findings) {
      expect(f.severity).toBeNull();
      expect(f.category).toBeNull();
      expect(f.confidence).toBeNull();
    }
  });

  it("an old payload without the sibling fields reads back null, empty and not advisory", async () => {
    const { pass } = await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass(),
    );
    expect(pass.siblingMode).toBeNull();
    expect(pass.siblingsOffered).toEqual([]);
    expect(pass.privateScanStatus).toBeNull();
    expect(pass.privateScanReason).toBeNull();
    expect(pass.privateScanMs).toBeNull();
    for (const o of pass.outcomes) expect(o.siblingsOpened).toEqual([]);
    for (const f of pass.findings) {
      expect(f.advisory).toBe(false);
      expect(f.siblingsRelied).toEqual([]);
    }
  });

  it("re-sending a pass replaces the sibling fields with the new values", async () => {
    const base = multiReviewerPass();
    await service.record(SYSTEM_PRINCIPAL, prId, {
      ...base,
      siblingMode: "available",
      siblingsOffered: ["org/sib-a"],
      privateScanStatus: "failed",
      privateScanReason: "timeout",
      privateScanDurationMs: 60000,
      findings: base.findings.map((f) => ({
        ...f,
        advisory: true,
        siblingsRelied: ["org/sib-a"],
      })),
    });
    const { pass, created } = await service.record(SYSTEM_PRINCIPAL, prId, {
      ...base,
      siblingMode: "off",
      privateScanStatus: "clean",
    });
    expect(created).toBe(false);
    expect(pass.siblingMode).toBe("off");
    expect(pass.siblingsOffered).toEqual([]);
    expect(pass.privateScanStatus).toBe("clean");
    expect(pass.privateScanReason).toBeNull();
    expect(pass.privateScanMs).toBeNull();
    expect(
      await prisma.reviewerOutcome.count({ where: { prRecordId: prId } }),
    ).toBe(3);
    expect(pass.findings.every((f) => !f.advisory)).toBe(true);
    expect(pass.findings.every((f) => f.siblingsRelied.length === 0)).toBe(
      true,
    );
  });

  it("stores a finding raised by two reviewers as one row naming both", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
    const shared = await prisma.reviewFinding.findMany({
      where: { prRecordId: prId, file: "src/auth.ts" },
    });
    expect(shared).toHaveLength(1);
    expect(shared[0]?.reviewers).toEqual([CODE, SECURITY]);
    expect(shared[0]).toMatchObject({
      verification: "verified",
      posted: true,
      line: 12,
      title: "Token compared with ==",
      commentId: "5001",
      accountId: ACCOUNT_A,
      repo: REPO,
    });
  });

  it("stores dropped and unverified verification states as given", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
    const dropped = await prisma.reviewFinding.findFirstOrThrow({
      where: { prRecordId: prId, file: "src/b.ts" },
    });
    expect(dropped.verification).toBe("dropped");
    expect(dropped.posted).toBe(false);
    expect(dropped.commentId).toBeNull();

    await service.record(SYSTEM_PRINCIPAL, prId, {
      ...multiReviewerPass({ commitSha: "sha-2" }),
      findings: multiReviewerPass().findings.map((f) => ({
        ...f,
        verification: "unverified" as const,
      })),
    });
    const unverified = await prisma.reviewFinding.findMany({
      where: { prRecordId: prId, commitSha: "sha-2" },
    });
    expect(unverified).toHaveLength(3);
    expect(new Set(unverified.map((f) => f.verification))).toEqual(
      new Set(["unverified"]),
    );
  });

  it("re-sending the same pass creates no duplicate rows", async () => {
    const first = await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass(),
    );
    const again = await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass(),
    );
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(
      await prisma.reviewerOutcome.count({ where: { prRecordId: prId } }),
    ).toBe(3);
    expect(
      await prisma.reviewFinding.count({ where: { prRecordId: prId } }),
    ).toBe(3);
  });

  it("two racing sends of the same pass still leave one copy", async () => {
    await Promise.all([
      service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass()),
      service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass()),
    ]);
    expect(
      await prisma.reviewerOutcome.count({ where: { prRecordId: prId } }),
    ).toBe(3);
    expect(
      await prisma.reviewFinding.count({ where: { prRecordId: prId } }),
    ).toBe(3);
  });

  it("a retry replaces the pass's rows with the latest send", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
    await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass({
        verdict: "APPROVE",
        totalFindings: 0,
        outcomes: [
          {
            reviewerType: CODE,
            model: "opus",
            returnedCount: 0,
            survivedCount: 0,
            postedCount: 0,
          },
        ],
        findings: [],
      }),
    );
    const rows = await prisma.reviewerOutcome.findMany({
      where: { prRecordId: prId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.verdict).toBe("APPROVE");
    expect(
      await prisma.reviewFinding.count({ where: { prRecordId: prId } }),
    ).toBe(0);
  });

  it("a new reviewed commit is a new pass", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
    const second = await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass({ commitSha: "sha-2" }),
    );
    expect(second.created).toBe(true);
    expect(
      await prisma.reviewerOutcome.count({ where: { prRecordId: prId } }),
    ).toBe(6);
    expect(
      await prisma.reviewFinding.count({ where: { prRecordId: prId } }),
    ).toBe(6);

    const passes = await service.list(SYSTEM_PRINCIPAL, prId);
    expect(passes.map((p) => p.passKey)).toEqual([
      "commit:sha-1",
      "commit:sha-2",
    ]);
    const filtered = await service.list(SYSTEM_PRINCIPAL, prId, {
      commitSha: "sha-2",
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.outcomes).toHaveLength(3);
  });

  it("keys a pass by review cycle when no commit is sent", async () => {
    const pass = multiReviewerPass({ commitSha: undefined, reviewCycle: 2 });
    await service.record(SYSTEM_PRINCIPAL, prId, pass);
    const again = await service.record(SYSTEM_PRINCIPAL, prId, pass);
    expect(again.created).toBe(false);
    expect(again.pass.passKey).toBe("cycle:2");
    expect(again.pass.reviewCycle).toBe(2);
    expect(again.pass.commitSha).toBeNull();
    expect(
      await prisma.reviewerOutcome.count({ where: { prRecordId: prId } }),
    ).toBe(3);
    const third = await service.record(
      SYSTEM_PRINCIPAL,
      prId,
      multiReviewerPass({ commitSha: undefined, reviewCycle: 3 }),
    );
    expect(third.created).toBe(true);
    expect(
      (await service.list(SYSTEM_PRINCIPAL, prId, { reviewCycle: 3 })).length,
    ).toBe(1);
  });

  it("is one transaction: a failure part-way keeps the earlier copy intact", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
    const failing = new ReviewPassService(
      failFindingWrites(prisma) as PrismaClient,
    );
    await expect(
      failing.record(
        SYSTEM_PRINCIPAL,
        prId,
        multiReviewerPass({ verdict: "APPROVE", totalFindings: 9 }),
      ),
    ).rejects.toThrow("injected finding write failure");

    const rows = await prisma.reviewerOutcome.findMany({
      where: { prRecordId: prId },
    });
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.verdict))).toEqual(new Set(["COMMENT"]));
    expect(
      await prisma.reviewFinding.count({ where: { prRecordId: prId } }),
    ).toBe(3);
  });

  it("does not write the existing findings ledger", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
    expect(await prisma.prFinding.count({ where: { prRecordId: prId } })).toBe(
      0,
    );
  });

  it("an unknown PR record is a NotFoundError with nothing written", async () => {
    let caught: unknown;
    try {
      await service.record(SYSTEM_PRINCIPAL, "missing-pr", multiReviewerPass());
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NotFoundError);
    expect(await prisma.reviewerOutcome.count()).toBe(0);
  });

  describe("scope enforced inside the service", () => {
    const sameScope: Principal = {
      ...SYSTEM_PRINCIPAL,
      repos: [REPO],
      accountId: ACCOUNT_A,
    };
    const otherRepo: Principal = {
      ...SYSTEM_PRINCIPAL,
      repos: ["org/other"],
      accountId: ACCOUNT_A,
    };
    const otherAccount: Principal = {
      ...SYSTEM_PRINCIPAL,
      repos: [REPO],
      accountId: ACCOUNT_B,
    };

    async function refused(p: Promise<unknown>): Promise<void> {
      const err = await p.then(
        () => undefined,
        (e) => e,
      );
      expect(err).toBeInstanceOf(NotFoundError);
      expect((err as Error).message).toBe("pr not found");
    }

    it("an in-scope principal can record, list and set the review id", async () => {
      await service.record(sameScope, prId, multiReviewerPass());
      expect(await service.list(sameScope, prId)).toHaveLength(1);
      const pass = await service.setGithubReviewId(
        sameScope,
        prId,
        "commit:sha-1",
        "9001",
      );
      expect(pass.githubReviewId).toBe("9001");
    });

    for (const [label, principal] of [
      ["out-of-scope repo", otherRepo],
      ["other account", otherAccount],
    ] as const) {
      it(`record refuses ${label} and writes nothing`, async () => {
        await refused(service.record(principal, prId, multiReviewerPass()));
        expect(await prisma.reviewerOutcome.count()).toBe(0);
      });

      it(`list refuses ${label}`, async () => {
        await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
        await refused(service.list(principal, prId));
      });

      it(`setGithubReviewId refuses ${label} and leaves the id unset`, async () => {
        await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
        await refused(
          service.setGithubReviewId(principal, prId, "commit:sha-1", "9001"),
        );
        const [listed] = await service.list(SYSTEM_PRINCIPAL, prId);
        expect(listed?.githubReviewId).toBeNull();
      });
    }

    it("a missing PR is the same masked not-found for list and setGithubReviewId", async () => {
      await refused(service.list(sameScope, "missing-pr"));
      await refused(
        service.setGithubReviewId(sameScope, "missing-pr", "k", "1"),
      );
    });
  });

  it("removing the PR record removes its pass rows", async () => {
    await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
    await prisma.pullRequest.delete({ where: { id: prId } });
    expect(await prisma.reviewerOutcome.count()).toBe(0);
    expect(await prisma.reviewFinding.count()).toBe(0);
  });

  describe("setGithubReviewId (quality-recording-6.1)", () => {
    it("sets the id on every outcome row and the read returns it", async () => {
      await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
      const pass = await service.setGithubReviewId(
        SYSTEM_PRINCIPAL,
        prId,
        "commit:sha-1",
        "9001",
      );
      expect(pass.githubReviewId).toBe("9001");
      const rows = await prisma.reviewerOutcome.findMany({
        where: { prRecordId: prId },
      });
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.githubReviewId === "9001")).toBe(true);
      const [listed] = await service.list(SYSTEM_PRINCIPAL, prId);
      expect(listed?.githubReviewId).toBe("9001");
    });

    it("a pass with no id reads back null", async () => {
      await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
      const [listed] = await service.list(SYSTEM_PRINCIPAL, prId);
      expect(listed?.githubReviewId).toBeNull();
    });

    it("re-sending the same id changes nothing", async () => {
      await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
      await service.setGithubReviewId(
        SYSTEM_PRINCIPAL,
        prId,
        "commit:sha-1",
        "9001",
      );
      const pass = await service.setGithubReviewId(
        SYSTEM_PRINCIPAL,
        prId,
        "commit:sha-1",
        "9001",
      );
      expect(pass.githubReviewId).toBe("9001");
    });

    it("a different id for a pass that already has one is ignored", async () => {
      await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
      await service.setGithubReviewId(
        SYSTEM_PRINCIPAL,
        prId,
        "commit:sha-1",
        "9001",
      );
      const pass = await service.setGithubReviewId(
        SYSTEM_PRINCIPAL,
        prId,
        "commit:sha-1",
        "9002",
      );
      expect(pass.githubReviewId).toBe("9001");
      const rows = await prisma.reviewerOutcome.findMany({
        where: { prRecordId: prId },
      });
      expect(rows.every((r) => r.githubReviewId === "9001")).toBe(true);
    });

    it("only the named pass is touched", async () => {
      await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
      await service.record(
        SYSTEM_PRINCIPAL,
        prId,
        multiReviewerPass({ commitSha: "sha-2" }),
      );
      await service.setGithubReviewId(
        SYSTEM_PRINCIPAL,
        prId,
        "commit:sha-2",
        "9002",
      );
      const passes = await service.list(SYSTEM_PRINCIPAL, prId);
      expect(passes.map((p) => p.githubReviewId).sort()).toEqual([
        "9002",
        null,
      ] as unknown as string[]);
    });

    it("an unknown pass is a NotFoundError and writes nothing", async () => {
      await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
      let caught: unknown;
      try {
        await service.setGithubReviewId(
          SYSTEM_PRINCIPAL,
          prId,
          "commit:nope",
          "9001",
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NotFoundError);
      expect(
        await prisma.reviewerOutcome.count({
          where: { githubReviewId: { not: null } },
        }),
      ).toBe(0);
    });

    it("re-recording a pass leaves its new rows without an id", async () => {
      await service.record(SYSTEM_PRINCIPAL, prId, multiReviewerPass());
      await service.setGithubReviewId(
        SYSTEM_PRINCIPAL,
        prId,
        "commit:sha-1",
        "9001",
      );
      const { pass } = await service.record(
        SYSTEM_PRINCIPAL,
        prId,
        multiReviewerPass(),
      );
      expect(pass.githubReviewId).toBeNull();
    });
  });

  describe("through the app", () => {
    let ADMIN: string;
    let AGENT_B: string;

    beforeEach(async () => {
      await prisma.taskToken.deleteMany();
      const tokens = new TaskTokenService(prisma);
      ADMIN = (await tokens.create(SYSTEM_PRINCIPAL, "rp-admin")).rawToken;
      AGENT_B = (
        await tokens.create(SYSTEM_PRINCIPAL, "rp-agent", "agent-rp-b")
      ).rawToken;
    });

    afterEach(async () => {
      await prisma.taskToken.deleteMany();
    });

    function makeApp() {
      return createTaskStoreApp({
        taskService: new TaskService(prisma),
        tokenService: new TaskTokenService(prisma),
        sessionService: new SessionService(prisma),
        pullRequestService: new PullRequestService(prisma),
        reviewPassService: new ReviewPassService(prisma),
        // The agent token belongs to account B; the PR is in account A.
        scopeResolver: async () => ({ repos: [REPO], accountId: ACCOUNT_B }),
      });
    }

    it("POST writes the pass and GET reads it back", async () => {
      const app = makeApp();
      const headers = {
        Authorization: `Bearer ${ADMIN}`,
        "Content-Type": "application/json",
      };
      const post = await app.request(`/prs/${prId}/review-passes`, {
        method: "POST",
        headers,
        body: JSON.stringify(multiReviewerPass()),
      });
      expect(post.status).toBe(201);
      const resend = await app.request(`/prs/${prId}/review-passes`, {
        method: "POST",
        headers,
        body: JSON.stringify(multiReviewerPass()),
      });
      expect(resend.status).toBe(200);

      const get = await app.request(`/prs/${prId}/review-passes`, {
        headers,
      });
      expect(get.status).toBe(200);
      const body = (await get.json()) as {
        passes: Array<{ outcomes: unknown[]; findings: unknown[] }>;
      };
      expect(body.passes).toHaveLength(1);
      expect(body.passes[0]?.outcomes).toHaveLength(3);
      expect(body.passes[0]?.findings).toHaveLength(3);
    });

    it("POST with originalText: GET /prs/:id/review-passes returns it", async () => {
      const app = makeApp();
      const headers = {
        Authorization: `Bearer ${ADMIN}`,
        "Content-Type": "application/json",
      };
      const base = multiReviewerPass();
      const body = {
        ...base,
        findings: base.findings.map((f, i) =>
          i === 1 ? { ...f, originalText: "secretCall(userInput)" } : f,
        ),
      };
      const post = await app.request(`/prs/${prId}/review-passes`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      expect(post.status).toBe(201);
      const get = await app.request(`/prs/${prId}/review-passes`, { headers });
      const out = (await get.json()) as {
        passes: Array<{ findings: Array<{ originalText: string | null }> }>;
      };
      expect(out.passes[0]?.findings.map((f) => f.originalText)).toEqual([
        null,
        "secretCall(userInput)",
        null,
      ]);
    });

    it("an agent token from another account gets 404 and writes nothing", async () => {
      const app = makeApp();
      const res = await app.request(`/prs/${prId}/review-passes`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${AGENT_B}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(multiReviewerPass()),
      });
      expect(res.status).toBe(404);
      expect(await prisma.reviewerOutcome.count()).toBe(0);
    });
  });
});

/**
 * Wraps a real PrismaClient so that inside every interactive `$transaction`
 * the finding insert throws after the outcome rows were already rewritten —
 * proving the pass write rolls back as a unit.
 */
function failFindingWrites(real: PrismaClient): PrismaClient {
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
      return (fn: (tx: PrismaClient) => Promise<unknown>, opts?: unknown) =>
        (
          target.$transaction as unknown as (
            f: (tx: PrismaClient) => Promise<unknown>,
            o?: unknown,
          ) => Promise<unknown>
        )(
          (tx) =>
            fn(
              new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp !== "reviewFinding") {
                    return Reflect.get(txTarget, txProp, txReceiver);
                  }
                  return {
                    ...txTarget.reviewFinding,
                    deleteMany: txTarget.reviewFinding.deleteMany.bind(
                      txTarget.reviewFinding,
                    ),
                    createMany: async () => {
                      throw new Error("injected finding write failure");
                    },
                  };
                },
              }),
            ),
          opts,
        );
    },
  });
}
