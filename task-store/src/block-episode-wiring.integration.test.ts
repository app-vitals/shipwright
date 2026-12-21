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
import type { PullRequest, Task } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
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
      expect(open[0]).toMatchObject({ hitl: false, endTime: null });
      await tasks.unblock(SYSTEM_PRINCIPAL, "T-12");
      expect((await taskEpisodes("T-12"))[0]?.endedBy).toBe("human");
    });
  });

  describe("pull requests", () => {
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
});
