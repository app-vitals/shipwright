/**
 * task-store/src/pr-verdict.integration.test.ts
 *
 * PR quality verdict stamping through PullRequestService.update() against a
 * real Postgres DB: stamping on the merged/closed transition with linked tasks
 * joined by (account, repo, PR number), late-count re-evaluation, finality,
 * origin gating, and the PATCH/GET response shape.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/pv";

describeOrSkip("PR quality verdict (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  async function seedPr(prNumber: number, extra: object = {}) {
    return prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: REPO,
        prNumber,
        origin: "shipwright",
        commitsAtOpen: 2,
        reviewState: "approved",
        reviewedAt: "2026-01-01T00:00:00.000Z",
        ...extra,
      },
    });
  }

  async function seedTask(
    pr: number,
    ciFixAttempts: number | null,
    extra: object = {},
  ) {
    return prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: `pv task ${pr}`,
        status: "pr_open",
        repo: REPO,
        pr,
        ciFixAttempts,
        ...extra,
      },
    });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new PullRequestService(prisma);
    await prisma.taskEvent.deleteMany({ where: { task: { repo: REPO } } });
    await prisma.task.deleteMany({ where: { repo: REPO } });
    await prisma.pullRequestEvent.deleteMany({
      where: { pullRequest: { repo: REPO } },
    });
    await prisma.pullRequest.deleteMany({ where: { repo: REPO } });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("a new record has no verdict", async () => {
    const pr = await seedPr(1);
    const read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.verdictOutcome).toBeNull();
    expect(read?.verdictMissedParts).toEqual([]);
    expect(read?.verdictEvaluatedAt).toBeNull();
  });

  it("stamps perfect on merge when every part passes", async () => {
    const pr = await seedPr(2);
    await seedTask(2, 0);
    const updated = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 2,
    });
    expect(updated.verdictOutcome).toBe("perfect");
    expect(updated.verdictCommits).toBe("pass");
    expect(updated.verdictCi).toBe("pass");
    expect(updated.verdictReview).toBe("pass");
    expect(updated.verdictMissedParts).toEqual([]);
    expect(updated.verdictEvaluatedAt).not.toBeNull();
  });

  it("two linked tasks, one with a CI fix attempt -> ci miss", async () => {
    const pr = await seedPr(3);
    await seedTask(3, 0);
    await seedTask(3, 1);
    const updated = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 2,
    });
    expect(updated.verdictCi).toBe("miss");
    expect(updated.verdictOutcome).toBe("missed");
    expect(updated.verdictMissedParts).toEqual(["ci"]);
  });

  it("does not count tasks of another PR, repo or account", async () => {
    const pr = await seedPr(4);
    await seedTask(4, 0);
    await seedTask(99, 3);
    await seedTask(4, 3, { repo: "org/other" });
    await seedTask(4, 3, { accountId: "other-account" });
    const updated = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 2,
    });
    expect(updated.verdictCi).toBe("pass");
    await prisma.task.deleteMany({
      where: { OR: [{ repo: "org/other" }, { accountId: "other-account" }] },
    });
  });

  it("a patch cycle -> missed with review listed", async () => {
    const pr = await seedPr(5, { patchCycles: 1 });
    await seedTask(5, 0);
    const updated = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 2,
    });
    expect(updated.verdictOutcome).toBe("missed");
    expect(updated.verdictMissedParts).toEqual(["review"]);
  });

  it("closed unmerged -> closed_without_merge", async () => {
    const pr = await seedPr(6);
    const updated = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "closed",
    });
    expect(updated.verdictOutcome).toBe("closed_without_merge");
  });

  it("a person merging with no count recorded still gets a (blank) verdict", async () => {
    const pr = await seedPr(7, { commitsAtOpen: null });
    await seedTask(7, 0);
    const updated = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
    });
    expect(updated.verdictOutcome).toBe("blank");
    expect(updated.verdictCommits).toBe("unknown");
    expect(updated.verdictEvaluatedAt).not.toBeNull();
  });

  it("a non-Shipwright PR gets no verdict", async () => {
    for (const [n, origin] of [
      [8, "human"],
      [9, null],
    ] as const) {
      const pr = await seedPr(n, { origin });
      const updated = await service.update(SYSTEM_PRINCIPAL, pr.id, {
        state: "merged",
        commitsAtMerge: 2,
      });
      expect(updated.verdictOutcome).toBeNull();
    }
  });

  it("an update that is not a transition does not evaluate", async () => {
    const pr = await seedPr(10);
    const updated = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      commitsAtMerge: 2,
    });
    expect(updated.verdictOutcome).toBeNull();
  });

  it("blank becomes perfect when a late count of 0 arrives", async () => {
    const pr = await seedPr(11);
    await seedTask(11, 0);
    const blank = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
    });
    expect(blank.verdictOutcome).toBe("blank");
    const late = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      commitsAtMerge: 2,
    });
    expect(late.verdictOutcome).toBe("perfect");
    expect(late.verdictCommits).toBe("pass");
  });

  it("blank becomes missed with commits listed when a late count above 0 arrives", async () => {
    const pr = await seedPr(12);
    await seedTask(12, 0);
    await service.update(SYSTEM_PRINCIPAL, pr.id, { state: "merged" });
    const late = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      commitsAtMerge: 5,
    });
    expect(late.verdictOutcome).toBe("missed");
    expect(late.verdictMissedParts).toEqual(["commits"]);
  });

  it("blank becomes perfect when a late count at open arrives", async () => {
    const pr = await seedPr(14, { commitsAtOpen: null });
    await seedTask(14, 0);
    const blank = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 2,
    });
    expect(blank.verdictOutcome).toBe("blank");
    const late = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      commitsAtOpen: 2,
    });
    expect(late.verdictOutcome).toBe("perfect");
    expect(late.verdictCommits).toBe("pass");
  });

  it("a late count does not stamp a never-evaluated merged PR", async () => {
    const pr = await seedPr(13, { state: "merged" });
    const late = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      commitsAtMerge: 5,
    });
    expect(late.verdictOutcome).toBeNull();
  });

  it("a final verdict ignores later counters, counts and task changes", async () => {
    const pr = await seedPr(14, { patchCycles: 1 });
    const task = await seedTask(14, 0);
    const first = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 2,
    });
    expect(first.verdictOutcome).toBe("missed");
    expect(first.verdictMissedParts).toEqual(["review"]);

    await prisma.task.update({
      where: { id: task.id },
      data: { ciFixAttempts: 4 },
    });
    await prisma.pullRequest.update({
      where: { id: pr.id },
      data: { patchCycles: 0 },
    });
    const again = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 9,
    });
    expect(again.verdictOutcome).toBe("missed");
    expect(again.verdictMissedParts).toEqual(["review"]);
    expect(again.verdictCommits).toBe("pass");
    expect(again.verdictCi).toBe("pass");
    expect(again.verdictEvaluatedAt).toBe(first.verdictEvaluatedAt);
  });

  it("a perfect verdict stays perfect after later activity", async () => {
    const pr = await seedPr(15);
    await seedTask(15, 0);
    const first = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 2,
    });
    expect(first.verdictOutcome).toBe("perfect");
    await prisma.pullRequest.update({
      where: { id: pr.id },
      data: { patchCycles: 2 },
    });
    const again = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      commitsAtMerge: 8,
    });
    expect(again.verdictOutcome).toBe("perfect");
    expect(again.verdictMissedParts).toEqual([]);
  });

  it("a closed_without_merge verdict is final", async () => {
    const pr = await seedPr(16);
    await service.update(SYSTEM_PRINCIPAL, pr.id, { state: "closed" });
    const again = await service.update(SYSTEM_PRINCIPAL, pr.id, {
      state: "merged",
      commitsAtMerge: 2,
    });
    expect(again.verdictOutcome).toBe("closed_without_merge");
  });

  it("PATCH then GET over HTTP returns the verdict", async () => {
    const pr = await seedPr(17);
    await seedTask(17, 0);
    const tokenService = new TaskTokenService(prisma);
    const rawToken = (
      await tokenService.create(SYSTEM_PRINCIPAL, "pv-integration")
    ).rawToken;
    const app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      pullRequestService: service,
      sessionService: new SessionService(prisma),
    });
    const headers = {
      Authorization: `Bearer ${rawToken}`,
      "Content-Type": "application/json",
    };
    const patched = await app.request(`/prs/${pr.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ state: "merged", commitsAtMerge: 2 }),
    });
    expect(patched.status).toBe(200);
    const got = (await (
      await app.request(`/prs/${pr.id}`, { headers })
    ).json()) as Record<string, unknown>;
    expect(got.verdictOutcome).toBe("perfect");
    expect(got.verdictMissedParts).toEqual([]);
    expect(typeof got.verdictEvaluatedAt).toBe("string");
  });
});
