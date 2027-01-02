/**
 * task-store/src/block-episode-wiring.integration.test.ts
 *
 * Real-database tests for the after-commit `onTransition` callback and the block
 * episode recorder wired through TaskService, PullRequestService and
 * StaleClaimReaper (pipeline-friction 1.3). Requires
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createBlockEpisodeRecorder } from "./block-episode-recorder.ts";
import { BlockEpisodeService } from "./block-episode-service.ts";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { DocumentService } from "./document-service.ts";
import type { PullRequest, Task } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionPlanService } from "./session-plan-service.ts";
import { StaleClaimReaper } from "./stale-claim-reaper.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const GATE_TEXT = "gate: review missing shipwright:code-reviewer";

describeOrSkip("block episodes through the services (integration)", () => {
  let prisma: PrismaClient;
  let episodes: BlockEpisodeService;
  let tasks: TaskService;
  let prs: PullRequestService;

  async function clean() {
    await prisma.blockEpisode.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    const recorder = createBlockEpisodeRecorder(prisma);
    episodes = new BlockEpisodeService(prisma);
    tasks = new TaskService(
      prisma,
      undefined,
      undefined,
      undefined,
      undefined,
      recorder.task,
    );
    prs = new PullRequestService(prisma, undefined, undefined, recorder.pr);
    await clean();
  });
  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  async function seedTask(
    id: string,
    extra: Record<string, unknown> = {},
  ): Promise<Task> {
    return prisma.task.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT_ID,
        title: id,
        status: "pending",
        repo: "org/r",
        ...extra,
      },
    });
  }

  async function seedPr(
    prNumber: number,
    extra: Record<string, unknown> = {},
  ): Promise<PullRequest> {
    return prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "org/r",
        prNumber,
        ...extra,
      },
    });
  }

  const taskEpisodes = (id: string) =>
    episodes.listForSubject(DEFAULT_ACCOUNT_ID, "task", id);
  const prEpisodes = (id: string) =>
    episodes.listForSubject(DEFAULT_ACCOUNT_ID, "pull_request", id);

  describe("PRs blocked after merge", () => {
    it("stays open through later writes that do not touch blocked", async () => {
      const row = await seedPr(71, {
        state: "merged",
        mergedAt: "2026-01-01T00:00:00.000Z",
      });
      await prs.update(SYSTEM_PRINCIPAL, row.id, {
        blocked: true,
        blockedReason: "post-merge problem",
      });
      await prs.update(SYSTEM_PRINCIPAL, row.id, { staged: true });
      await prs.complete(SYSTEM_PRINCIPAL, row.id);
      const [e] = await prEpisodes(row.id);
      expect([e?.endTime, e?.endedBy]).toEqual([null, null]);

      await prs.unblock(SYSTEM_PRINCIPAL, row.id);
      const [closed] = await prEpisodes(row.id);
      expect([closed?.endedBy, closed?.endedMethod]).toEqual([
        "human",
        "unblock",
      ]);
    });
  });

  describe("tasks", () => {
    it("block then unblock leaves one closed episode ended by a human", async () => {
      await seedTask("T-1", { hitl: true });
      await tasks.update(SYSTEM_PRINCIPAL, "T-1", {
        status: "blocked",
        blockedReason: GATE_TEXT,
      });
      const open = await taskEpisodes("T-1");
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({
        reasonCode: "gate",
        resolver: "human",
        hitl: true,
        repo: "org/r",
        endTime: null,
      });

      await tasks.unblock(SYSTEM_PRINCIPAL, "T-1");
      const closed = await taskEpisodes("T-1");
      expect(closed).toHaveLength(1);
      expect(closed[0]?.endedBy).toBe("human");
      expect(closed[0]?.endTime).not.toBeNull();
    });

    it("fail() blocks and a PATCH back to pending closes it as auto", async () => {
      await seedTask("T-2");
      await tasks.fail(SYSTEM_PRINCIPAL, "T-2", "pr_creation_failed");
      await tasks.update(SYSTEM_PRINCIPAL, "T-2", {
        status: "pending",
        blockedReason: null,
      });
      const [e] = await taskEpisodes("T-2");
      expect([e?.reasonCode, e?.endedBy]).toEqual([
        "pr_creation_failed",
        "auto",
      ]);
    });

    it("merging a blocked task closes the episode as merged", async () => {
      await seedTask("T-3");
      await tasks.update(SYSTEM_PRINCIPAL, "T-3", {
        status: "blocked",
        blockedReason: "x",
      });
      await tasks.update(SYSTEM_PRINCIPAL, "T-3", { status: "merged" });
      const all = await taskEpisodes("T-3");
      expect(all).toHaveLength(1);
      expect(all[0]?.endedBy).toBe("merged");
    });

    it("unblocking a task blocked after merge ends it as human by unblock", async () => {
      await seedPr(70, { state: "merged" });
      await seedTask("T-20", {
        status: "merged",
        pr: 70,
        mergedAt: "2026-01-01T00:00:00.000Z",
      });
      await tasks.update(SYSTEM_PRINCIPAL, "T-20", {
        status: "blocked",
        blockedReason: "x",
      });
      const unblocked = await tasks.unblock(SYSTEM_PRINCIPAL, "T-20");
      expect(unblocked.status).toBe("merged");
      const [e] = await taskEpisodes("T-20");
      expect([e?.endedBy, e?.endedMethod, e?.endedActor]).toEqual([
        "human",
        "unblock",
        "system",
      ]);
    });

    it("a re-block with no reason records none and null text, not the leftover", async () => {
      await seedTask("T-21");
      await tasks.update(SYSTEM_PRINCIPAL, "T-21", {
        status: "blocked",
        blockedReason: GATE_TEXT,
        blockedReasonCode: "needs_decision",
      });
      await tasks.update(SYSTEM_PRINCIPAL, "T-21", { status: "pending" });
      // The record keeps the earlier text.
      expect(
        (await prisma.task.findUnique({ where: { id: "T-21" } }))
          ?.blockedReason,
      ).toBe(GATE_TEXT);
      await tasks.fail(SYSTEM_PRINCIPAL, "T-21");
      const [first, second] = await taskEpisodes("T-21");
      expect([first?.endedMethod, first?.endedBy]).toEqual(["update", "auto"]);
      expect([
        second?.reasonCode,
        second?.reasonText,
        second?.checkName,
      ]).toEqual(["none", null, null]);
    });

    it("a re-block with identical text keeps the text", async () => {
      await seedTask("T-22");
      for (let i = 0; i < 2; i++) {
        await tasks.fail(SYSTEM_PRINCIPAL, "T-22", "same text");
        await tasks.update(SYSTEM_PRINCIPAL, "T-22", { status: "pending" });
      }
      expect((await taskEpisodes("T-22")).map((e) => e.reasonText)).toEqual([
        "same text",
        "same text",
      ]);
    });

    it("cancelling a blocked task closes the episode as cancelled", async () => {
      await seedTask("T-4");
      await tasks.update(SYSTEM_PRINCIPAL, "T-4", {
        status: "blocked",
        blockedReason: "x",
      });
      await tasks.update(SYSTEM_PRINCIPAL, "T-4", { status: "cancelled" });
      const all = await taskEpisodes("T-4");
      expect(all).toHaveLength(1);
      expect(all[0]?.endedBy).toBe("cancelled");
    });

    it("the skip-threshold auto-block opens a skip_spin episode", async () => {
      await seedTask("T-5");
      await tasks.recordSkip(SYSTEM_PRINCIPAL, "T-5", "nothing to do");
      await tasks.recordSkip(SYSTEM_PRINCIPAL, "T-5", "nothing to do");
      expect(await taskEpisodes("T-5")).toHaveLength(0);
      await tasks.recordSkip(SYSTEM_PRINCIPAL, "T-5", "nothing to do");
      const all = await taskEpisodes("T-5");
      expect(all).toHaveLength(1);
      expect(all[0]?.reasonCode).toBe("skip_spin");
      await tasks.unblock(SYSTEM_PRINCIPAL, "T-5");
      expect((await taskEpisodes("T-5"))[0]?.endedBy).toBe("human");
    });

    it("an explicit blockedReasonCode wins over parsing and is returned on read", async () => {
      await seedTask("T-6");
      await tasks.update(SYSTEM_PRINCIPAL, "T-6", {
        status: "blocked",
        blockedReason: GATE_TEXT,
        blockedReasonCode: "needs_decision",
      });
      const [e] = await taskEpisodes("T-6");
      expect([e?.reasonCode, e?.resolver]).toEqual(["needs_decision", "human"]);
      expect(
        (await tasks.get(SYSTEM_PRINCIPAL, "T-6"))?.blockedReasonCode,
      ).toBe("needs_decision");
      await tasks.unblock(SYSTEM_PRINCIPAL, "T-6");
      expect(
        (await tasks.get(SYSTEM_PRINCIPAL, "T-6"))?.blockedReasonCode,
      ).toBeNull();
    });

    it("an unseeded explicit code is stored as given with resolver unknown", async () => {
      await seedTask("T-7");
      await tasks.fail(
        SYSTEM_PRINCIPAL,
        "T-7",
        "something odd",
        "brand_new_code",
      );
      const [e] = await taskEpisodes("T-7");
      expect([e?.reasonCode, e?.resolver]).toEqual([
        "brand_new_code",
        "unknown",
      ]);
    });

    it("a callback that throws leaves the update committed and logs a warning", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const throwing = new TaskService(
          prisma,
          undefined,
          undefined,
          undefined,
          undefined,
          () => {
            throw new Error("recorder down");
          },
        );
        await seedTask("T-8");
        const updated = await throwing.update(SYSTEM_PRINCIPAL, "T-8", {
          status: "blocked",
          blockedReason: "x",
        });
        expect(updated.status).toBe("blocked");
        expect(
          (await prisma.task.findUnique({ where: { id: "T-8" } }))?.status,
        ).toBe("blocked");
        expect(warn).toHaveBeenCalled();
        expect(await taskEpisodes("T-8")).toHaveLength(0);
      } finally {
        warn.mockRestore();
      }
    });

    it("the callback runs after commit: it sees the committed row", async () => {
      let seen: string | undefined;
      const probing = new TaskService(
        prisma,
        undefined,
        undefined,
        undefined,
        undefined,
        async (_b, after) => {
          seen = (await prisma.task.findUnique({ where: { id: after.id } }))
            ?.status;
        },
      );
      await seedTask("T-9");
      await probing.update(SYSTEM_PRINCIPAL, "T-9", {
        status: "blocked",
        blockedReason: "x",
      });
      expect(seen).toBe("blocked");
    });

    it("a rolled-back update fires no callback", async () => {
      const calls: string[] = [];
      const svc = new TaskService(
        prisma,
        undefined,
        undefined,
        undefined,
        undefined,
        (_b, _a, method) => {
          calls.push(method);
        },
      );
      await seedTask("T-10");
      await expect(
        svc.update(SYSTEM_PRINCIPAL, "T-10", { status: "pr_open" }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    });

    it("a service with no callback behaves as before and records nothing", async () => {
      const plain = new TaskService(prisma);
      await seedTask("T-11");
      await plain.update(SYSTEM_PRINCIPAL, "T-11", {
        status: "blocked",
        blockedReason: "x",
      });
      await plain.unblock(SYSTEM_PRINCIPAL, "T-11");
      expect(await taskEpisodes("T-11")).toHaveLength(0);
    });

    it("the stale-claim reaper's skip auto-block opens an episode, unblock closes it", async () => {
      const NOW = new Date("2026-09-01T12:00:00.000Z");
      const STALE = new Date(
        NOW.getTime() - DEFAULT_CLAIM_TTL_MS - 5 * 60_000,
      ).toISOString();
      await seedTask("T-12", {
        status: "in_progress",
        claimedBy: "agent-a",
        claimedAt: STALE,
        heartbeatAt: STALE,
        skipCount: 2,
        lastSkipReason: "reaped without progress",
      });
      const reaper = new StaleClaimReaper(
        new TaskService(
          prisma,
          FixedClock(NOW),
          undefined,
          undefined,
          undefined,
          createBlockEpisodeRecorder(prisma).task,
        ),
        new PullRequestService(prisma, FixedClock(NOW)),
        FixedClock(NOW),
      );
      // Align the streak reason with the reaper's fixed reason first.
      const { NO_PROGRESS_SKIP_REASON } = await import("./task-service.ts");
      await prisma.task.update({
        where: { id: "T-12" },
        data: { lastSkipReason: NO_PROGRESS_SKIP_REASON },
      });
      expect(await reaper.reap()).toBe(1);
      const task = await prisma.task.findUnique({ where: { id: "T-12" } });
      expect(task?.status).toBe("blocked");
      const open = await taskEpisodes("T-12");
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({
        reasonCode: "skip_spin",
        hitl: false,
        endTime: null,
      });
      await tasks.unblock(SYSTEM_PRINCIPAL, "T-12");
      expect((await taskEpisodes("T-12"))[0]?.endedBy).toBe("human");
    });
  });

  describe("pull requests", () => {
    it("the CI-failure streak auto-block keeps its reason", async () => {
      const row = await seedPr(72);
      for (let i = 0; i < 3; i++) {
        await prs.patch(SYSTEM_PRINCIPAL, row.id, undefined, "build:abc");
      }
      const [e] = await prEpisodes(row.id);
      expect(e?.reasonCode).toBe("ci_streak");
      expect(e?.reasonText).toContain("build:abc");
    });

    it("block then unblock leaves one closed episode ended by a human", async () => {
      const pr = await seedPr(1);
      await prs.update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
        blockedReason: "main_red: main @ abc1234 is failing build",
      });
      const open = await prEpisodes(pr.id);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({
        reasonCode: "main_red",
        resolver: "either",
        groupKey: "main_red:abc1234:build",
        hitl: false,
        endTime: null,
      });
      await prs.unblock(SYSTEM_PRINCIPAL, pr.id);
      const closed = await prEpisodes(pr.id);
      expect(closed).toHaveLength(1);
      expect(closed[0]?.endedBy).toBe("human");
    });

    it("a PATCH that lifts the block closes it as auto and drops the code", async () => {
      const pr = await seedPr(2);
      await prs.update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
        blockedReason: "x",
        blockedReasonCode: "needs_decision",
      });
      await prs.update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: false,
        blockedReason: null,
      });
      const [e] = await prEpisodes(pr.id);
      expect([e?.reasonCode, e?.endedBy]).toEqual(["needs_decision", "auto"]);
      expect(
        (await prs.get(SYSTEM_PRINCIPAL, pr.id))?.blockedReasonCode,
      ).toBeNull();
    });

    it("merging a blocked PR closes the episode as merged", async () => {
      const pr = await seedPr(3);
      await prs.update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
        blockedReason: "Squash merge failed",
      });
      await prs.update(SYSTEM_PRINCIPAL, pr.id, {
        state: "merged",
        blocked: true,
      });
      const all = await prEpisodes(pr.id);
      expect(all).toHaveLength(1);
      expect(all[0]?.endedBy).toBe("merged");
    });

    it("closing a blocked PR closes the episode as cancelled", async () => {
      const pr = await seedPr(4);
      await prs.update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
        blockedReason: "x",
      });
      await prs.update(SYSTEM_PRINCIPAL, pr.id, { state: "closed" });
      const all = await prEpisodes(pr.id);
      expect(all).toHaveLength(1);
      expect(all[0]?.endedBy).toBe("cancelled");
    });

    it("the skip-threshold auto-block opens a skip_spin episode", async () => {
      const pr = await seedPr(5);
      await prs.recordSkip(SYSTEM_PRINCIPAL, pr.id);
      await prs.recordSkip(SYSTEM_PRINCIPAL, pr.id);
      expect(await prEpisodes(pr.id)).toHaveLength(0);
      await prs.recordSkip(SYSTEM_PRINCIPAL, pr.id);
      const all = await prEpisodes(pr.id);
      expect(all).toHaveLength(1);
      expect(all[0]?.reasonCode).toBe("skip_spin");
      await prs.unblock(SYSTEM_PRINCIPAL, pr.id);
      expect((await prEpisodes(pr.id))[0]?.endedBy).toBe("human");
    });

    it("an explicit code wins; an unseeded code is stored as given with resolver unknown", async () => {
      const a = await seedPr(6);
      await prs.update(SYSTEM_PRINCIPAL, a.id, {
        blocked: true,
        blockedReason: GATE_TEXT,
        blockedReasonCode: "brand_new_code",
      });
      const b = await seedPr(7);
      await prs.update(SYSTEM_PRINCIPAL, b.id, {
        blocked: true,
        blockedReason: "free text",
        blockedReasonCode: "access_required",
      });
      const [ea] = await prEpisodes(a.id);
      const [eb] = await prEpisodes(b.id);
      expect([ea?.reasonCode, ea?.resolver]).toEqual([
        "brand_new_code",
        "unknown",
      ]);
      expect([eb?.reasonCode, eb?.resolver]).toEqual([
        "access_required",
        "human",
      ]);
    });

    it("a callback that throws leaves the update committed and logs a warning", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const throwing = new PullRequestService(
          prisma,
          undefined,
          undefined,
          () => {
            throw new Error("recorder down");
          },
        );
        const pr = await seedPr(8);
        const updated = await throwing.update(SYSTEM_PRINCIPAL, pr.id, {
          blocked: true,
          blockedReason: "x",
        });
        expect(updated.blocked).toBe(true);
        expect((await prs.get(SYSTEM_PRINCIPAL, pr.id))?.blocked).toBe(true);
        await throwing.unblock(SYSTEM_PRINCIPAL, pr.id);
        expect((await prs.get(SYSTEM_PRINCIPAL, pr.id))?.blocked).toBe(false);
        expect(warn).toHaveBeenCalledTimes(2);
        expect(await prEpisodes(pr.id)).toHaveLength(0);
      } finally {
        warn.mockRestore();
      }
    });

    it("a service with no callback behaves as before and records nothing", async () => {
      const plain = new PullRequestService(prisma);
      const pr = await seedPr(9);
      await plain.update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
        blockedReason: "x",
      });
      await plain.unblock(SYSTEM_PRINCIPAL, pr.id);
      expect(await prEpisodes(pr.id)).toHaveLength(0);
    });
  });

  // ─── block-reasons 2.1: an episode for every block ────────────────────────

  const blockedInput = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    accountId: DEFAULT_ACCOUNT_ID,
    title: id,
    status: "blocked" as const,
    blockedReason: GATE_TEXT,
    blockedReasonCode: "needs_decision",
    repo: "org/r",
    branch: `feat/${id}`,
    ...extra,
  });
  const account = { accountOverride: DEFAULT_ACCOUNT_ID };

  const expectCreateEpisode = async (id: string) => {
    const all = await taskEpisodes(id);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      reasonText: GATE_TEXT,
      reasonCode: "needs_decision",
      repo: "org/r",
      endTime: null,
    });
  };

  describe("creates", () => {
    it("create() of a blocked task opens an episode; unblock closes it", async () => {
      await tasks.create(SYSTEM_PRINCIPAL, blockedInput("C-1"), account);
      await expectCreateEpisode("C-1");
      await tasks.unblock(SYSTEM_PRINCIPAL, "C-1");
      expect((await taskEpisodes("C-1"))[0]?.endedBy).toBe("human");
    });

    it("create() of a pending task opens none", async () => {
      await tasks.create(
        SYSTEM_PRINCIPAL,
        blockedInput("C-2", {
          status: "pending",
          blockedReason: null,
          blockedReasonCode: null,
        }),
        account,
      );
      expect(await taskEpisodes("C-2")).toHaveLength(0);
    });

    it("bulk() of three blocked tasks leaves three episodes", async () => {
      const ids = ["B-1", "B-2", "B-3"];
      await tasks.bulk(
        SYSTEM_PRINCIPAL,
        ids.map((id) => blockedInput(id)),
        undefined,
        account,
      );
      for (const id of ids) await expectCreateEpisode(id);
    });

    it("the plan write opens an episode for a blocked task", async () => {
      const plan = new SessionPlanService(
        prisma,
        tasks,
        new DocumentService(prisma),
      );
      await plan.plan(
        {
          session: "episode-plan",
          accountId: DEFAULT_ACCOUNT_ID,
          holder: "h",
          plan: { repo: "org/r", path: "planning/x/PLAN.md" },
          tasks: [blockedInput("P-1")],
          specs: [],
        },
        SYSTEM_PRINCIPAL,
      );
      await expectCreateEpisode("P-1");
    });

    it("a rolled-back plan write leaves no episode", async () => {
      const plan = new SessionPlanService(
        prisma,
        tasks,
        new DocumentService(prisma),
      );
      await expect(
        plan.plan(
          {
            session: "episode-plan",
            accountId: DEFAULT_ACCOUNT_ID,
            holder: "h",
            plan: { repo: "org/r", path: "planning/x/PLAN.md" },
            tasks: [blockedInput("P-2"), blockedInput("P-2")],
            specs: [],
          },
          SYSTEM_PRINCIPAL,
        ),
      ).rejects.toThrow();
      expect(await taskEpisodes("P-2")).toHaveLength(0);
    });

    it("a create rolled back by a webhook failure fires no callback", async () => {
      const calls: string[] = [];
      const svc = new TaskService(
        prisma,
        undefined,
        async () => {
          throw new Error("webhook down");
        },
        undefined,
        undefined,
        (_b, _a, method) => {
          calls.push(method);
        },
      );
      await expect(
        svc.create(SYSTEM_PRINCIPAL, blockedInput("C-3"), account),
      ).rejects.toThrow("webhook down");
      await expect(
        svc.bulk(SYSTEM_PRINCIPAL, [blockedInput("C-4")], undefined, account),
      ).rejects.toThrow("webhook down");
      expect(calls).toEqual([]);
    });

    it("a failed episode write logs a warning and keeps the created tasks", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const svc = new TaskService(
          prisma,
          undefined,
          undefined,
          undefined,
          undefined,
          () => {
            throw new Error("recorder down");
          },
        );
        await svc.create(SYSTEM_PRINCIPAL, blockedInput("C-5"), account);
        const res = await svc.bulk(
          SYSTEM_PRINCIPAL,
          [blockedInput("C-6")],
          undefined,
          account,
        );
        expect(res.inserted).toBe(1);
        expect(await prisma.task.count()).toBe(2);
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("gate", () => {
    const miss = {
      phase: "dev-task" as const,
      outcome: "miss" as const,
      missing: ["shipwright:spec-compliance-reviewer"],
      mode: "enforce" as const,
    };
    const pass = { ...miss, outcome: "pass" as const, missing: [] };

    function gated(prService: PullRequestService) {
      return new TaskService(
        prisma,
        undefined,
        undefined,
        prService,
        undefined,
        createBlockEpisodeRecorder(prisma).task,
      );
    }

    it("task route: a first miss opens a PR episode, a second opens the task's, a pass closes only the PR's", async () => {
      await seedTask("G-1", { pr: 20, status: "pr_open" });
      const pr = await seedPr(20);
      const svc = gated(prs);

      await svc.recordGate(SYSTEM_PRINCIPAL, "G-1", miss, "agent-a");
      expect(await prEpisodes(pr.id)).toHaveLength(1);
      expect((await prEpisodes(pr.id))[0]).toMatchObject({
        reasonCode: "gate",
        endTime: null,
      });
      expect(await taskEpisodes("G-1")).toHaveLength(0);

      await svc.recordGate(SYSTEM_PRINCIPAL, "G-1", miss, "agent-a");
      expect(await prEpisodes(pr.id)).toHaveLength(1);
      const [open] = await taskEpisodes("G-1");
      expect(open).toMatchObject({ reasonCode: "gate", endTime: null });

      await svc.recordGate(SYSTEM_PRINCIPAL, "G-1", pass, "agent-a");
      const [closed] = await prEpisodes(pr.id);
      expect(closed?.endedBy).toBe("auto");
      expect(closed?.endTime).not.toBeNull();
      expect((await taskEpisodes("G-1"))[0]?.endTime).toBeNull();

      await svc.unblock(SYSTEM_PRINCIPAL, "G-1");
      expect((await taskEpisodes("G-1"))[0]?.endTime).not.toBeNull();
    });

    it("PR route: a miss opens a PR episode and a pass closes it", async () => {
      const pr = await seedPr(21);
      await prs.recordGate(SYSTEM_PRINCIPAL, pr.id, miss, "agent-a");
      const opened = await prEpisodes(pr.id);
      expect(opened).toHaveLength(1);
      expect(opened[0]).toMatchObject({
        reasonCode: "gate",
        reasonText: expect.stringContaining(
          "shipwright:spec-compliance-reviewer",
        ),
        endTime: null,
      });
      await prs.recordGate(SYSTEM_PRINCIPAL, pr.id, pass, "agent-a");
      expect((await prEpisodes(pr.id))[0]?.endTime).not.toBeNull();
    });

    it("task route: a failed PR episode write keeps the block", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const throwing = new PullRequestService(
          prisma,
          undefined,
          undefined,
          () => {
            throw new Error("recorder down");
          },
        );
        await seedTask("G-2", { pr: 22, status: "pr_open" });
        const pr = await seedPr(22);
        await gated(throwing).recordGate(
          SYSTEM_PRINCIPAL,
          "G-2",
          miss,
          "agent-a",
        );
        expect((await prs.get(SYSTEM_PRINCIPAL, pr.id))?.blocked).toBe(true);
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("PR PATCH blockedAt", () => {
    const T1 = "2026-09-01T10:00:00.000Z";
    const T2 = "2026-09-02T10:00:00.000Z";
    const at = (iso: string) =>
      new PullRequestService(prisma, FixedClock(new Date(iso)));

    it("stamps on block, keeps it while blocked, and restamps a new block", async () => {
      const pr = await seedPr(30);
      const first = await at(T1).update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
        blockedReason: "x",
      });
      expect(first.blockedAt).toBe(T1);
      const again = await at(T2).update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
        blockedReason: "y",
      });
      expect(again.blockedAt).toBe(T1);

      await at(T2).update(SYSTEM_PRINCIPAL, pr.id, { blocked: false });
      const reblocked = await at(T2).update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
      });
      expect(reblocked.blockedAt).toBe(T2);
    });

    it("keeps a caller-supplied blockedAt", async () => {
      const pr = await seedPr(31);
      const updated = await at(T2).update(SYSTEM_PRINCIPAL, pr.id, {
        blocked: true,
        blockedAt: T1,
      });
      expect(updated.blockedAt).toBe(T1);
    });
  });
});
