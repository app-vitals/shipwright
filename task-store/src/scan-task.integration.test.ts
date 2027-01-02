/**
 * task-store/src/scan-task.integration.test.ts
 *
 * Real-database tests for the failure notice of system-cron scan tasks: a
 * blocked scan task stays until a later scan task for the same account, cron
 * and repo succeeds (which cancels it) or fails (which replaces it). Driven
 * through the real TaskService write paths.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createBlockEpisodeRecorder } from "./block-episode-recorder.ts";
import { FixedClock } from "./clock.ts";
import type { Task, TaskStatus } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { NO_PROGRESS_SKIP_REASON, TaskService } from "./task-service.ts";
import type { WebhookDispatcher } from "./webhook-dispatcher.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCOUNT = "acct-scan";
const CRON = "scan-it-audit";
const REPO = "acme/widgets";
const NOW = "2026-11-20T12:00:00.000Z";
const day = (n: number) => new Date(`2026-11-${10 + n}T09:00:00.000Z`);

interface Seed {
  status: TaskStatus;
  /** Day offset; a larger number is a later-created scan task. */
  at: number;
  extra?: Record<string, unknown>;
}

interface Transition {
  id: string;
  from: string | null;
  to: string;
  method: string;
  actor: string | null;
}

describeOrSkip("scan task failure notices (integration)", () => {
  let prisma: PrismaClient;
  let tasks: TaskService;
  let dispatched: Array<Array<[string, string]>>;

  const clock = FixedClock(new Date(NOW));

  const record: WebhookDispatcher = async (_event, rows) => {
    dispatched.push((rows as Task[]).map((r) => [r.id, r.status]));
  };

  async function clean() {
    await prisma.blockEpisode.deleteMany({
      where: { subjectId: { startsWith: "SC-" } },
    });
    await prisma.taskEvent.deleteMany({
      where: { taskId: { startsWith: "SC-" } },
    });
    await prisma.task.deleteMany({ where: { id: { startsWith: "SC-" } } });
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany({ where: { accountId: ACCOUNT } });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    dispatched = [];
    tasks = new TaskService(prisma, clock, record);
    await clean();
  });

  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  async function seed(name: string, s: Seed): Promise<string> {
    const id = `SC-scan-${name}`;
    await prisma.task.create({
      data: {
        id,
        accountId: ACCOUNT,
        title: id,
        status: s.status,
        kind: "command",
        repo: REPO,
        source: "system-cron",
        originKind: "cron",
        originRef: CRON,
        createdAt: day(s.at),
        ...(s.status === "blocked"
          ? {
              blockedReason: `${name} broke`,
              blockedAt: day(s.at).toISOString(),
            }
          : {}),
        ...s.extra,
      },
    });
    return id;
  }

  const row = (id: string) => prisma.task.findUniqueOrThrow({ where: { id } });
  const statusOf = async (id: string) => (await row(id)).status;

  describe("a failing scan replaces the older notice", () => {
    it("cancels the older blocked scan when a later one fails", async () => {
      const older = await seed("old", {
        status: "blocked",
        at: 1,
        extra: { blockedReasonCode: "tooling", note: "kept note" },
      });
      const newer = await seed("new", { status: "in_progress", at: 2 });

      await tasks.fail(SYSTEM_PRINCIPAL, newer, "still broken");

      expect(await statusOf(newer)).toBe("blocked");
      const replaced = await row(older);
      expect(replaced.status).toBe("cancelled");
      expect(replaced.cancelledAt).toBe(NOW);
      expect(replaced.blockedReasonCode).toBeNull();
      expect(replaced.blockedReason).toBe("old broke");
      expect(replaced.note).toContain("kept note");
      expect(replaced.note).toContain(newer);
    });

    it("cancels it when the later one is blocked by PATCH", async () => {
      const older = await seed("old", { status: "blocked", at: 1 });
      const newer = await seed("new", { status: "pending", at: 2 });

      await tasks.update(SYSTEM_PRINCIPAL, newer, { status: "blocked" });

      expect(await statusOf(older)).toBe("cancelled");
      expect(await statusOf(newer)).toBe("blocked");
    });

    it("cancels it when the later one is auto-blocked by repeated skips", async () => {
      const older = await seed("old", { status: "blocked", at: 1 });
      const newer = await seed("new", {
        status: "pending",
        at: 2,
        extra: { skipCount: 2, lastSkipReason: "no-tooling" },
      });

      await tasks.recordSkip(SYSTEM_PRINCIPAL, newer, "no-tooling");

      expect(await statusOf(newer)).toBe("blocked");
      expect(await statusOf(older)).toBe("cancelled");
    });

    it("cancels it when the stale-claim reaper auto-blocks the later one", async () => {
      const older = await seed("old", { status: "blocked", at: 1 });
      const newer = await seed("new", {
        status: "in_progress",
        at: 2,
        extra: {
          claimedBy: "agent-1",
          claimedAt: day(2).toISOString(),
          heartbeatAt: day(2).toISOString(),
          skipCount: 2,
          lastSkipReason: NO_PROGRESS_SKIP_REASON,
        },
      });

      await tasks.reapStale(SYSTEM_PRINCIPAL, NOW, NOW);

      expect(await statusOf(newer)).toBe("blocked");
      expect(await statusOf(older)).toBe("cancelled");
      expect(dispatched).toEqual([[[older, "cancelled"]]]);
    });

    it("keeps only the newest notice when an older scan fails after a newer one", async () => {
      const older = await seed("old", { status: "in_progress", at: 1 });
      const newer = await seed("new", { status: "blocked", at: 2 });

      await tasks.fail(SYSTEM_PRINCIPAL, older, "late failure");

      expect(await statusOf(newer)).toBe("blocked");
      const replaced = await row(older);
      expect(replaced.status).toBe("cancelled");
      expect(replaced.note).toContain(newer);
    });

    it("keeps one notice when two scans fail at the same time", async () => {
      const older = await seed("old", { status: "in_progress", at: 1 });
      const newer = await seed("new", { status: "in_progress", at: 2 });
      // Hold both transactions open after their own write until both have
      // made it, so neither could see the other's block without a lock.
      let arrived = 0;
      let open!: () => void;
      const both = new Promise<void>((r) => {
        open = r;
      });
      const racing = new TaskService(prisma, clock, async (_event, rows) => {
        if ((rows as Task[])[0]?.status !== "blocked") return;
        if (++arrived === 2) open();
        await both;
      });

      await Promise.all([
        racing.fail(SYSTEM_PRINCIPAL, older, "a"),
        racing.fail(SYSTEM_PRINCIPAL, newer, "b"),
      ]);

      expect(await statusOf(newer)).toBe("blocked");
      expect(await statusOf(older)).toBe("cancelled");
    });
  });

  describe("a succeeding scan closes the older notices", () => {
    it("leaves nothing blocked after complete()", async () => {
      const first = await seed("first", { status: "blocked", at: 1 });
      const second = await seed("second", { status: "blocked", at: 2 });
      const newer = await seed("new", { status: "in_progress", at: 3 });

      await tasks.complete(SYSTEM_PRINCIPAL, newer);

      expect(await statusOf(newer)).toBe("done");
      for (const id of [first, second]) {
        const replaced = await row(id);
        expect(replaced.status).toBe("cancelled");
        expect(replaced.cancelledAt).toBe(NOW);
        expect(replaced.note).toContain(newer);
      }
    });

    it("leaves a notice created after the succeeding scan", async () => {
      const older = await seed("old", { status: "in_progress", at: 1 });
      const newer = await seed("new", { status: "blocked", at: 2 });

      await tasks.complete(SYSTEM_PRINCIPAL, older);

      expect(await statusOf(newer)).toBe("blocked");
    });

    it("closes notices when a PR unblock finishes a linked scan task", async () => {
      const older = await seed("old", { status: "blocked", at: 1 });
      const linked = await seed("linked", {
        status: "blocked",
        at: 2,
        extra: { pr: 7 },
      });
      await prisma.pullRequest.create({
        data: { accountId: ACCOUNT, repo: REPO, prNumber: 7, state: "merged" },
      });

      const { afterCommit } = await prisma.$transaction(
        (tx) =>
          tasks.unblockLinkedTasksInTx(tx, {
            accountId: ACCOUNT,
            repo: REPO,
            prNumber: 7,
          }),
        tasks.txOptions,
      );
      await afterCommit();

      expect(await statusOf(linked)).toBe("merged");
      expect(await statusOf(older)).toBe("cancelled");
    });
  });

  describe("what never closes a notice", () => {
    it("a cancelled newer scan", async () => {
      const older = await seed("old", { status: "blocked", at: 1 });
      const newer = await seed("new", { status: "pending", at: 2 });

      await tasks.update(SYSTEM_PRINCIPAL, newer, { status: "cancelled" });

      expect(await statusOf(older)).toBe("blocked");
    });

    it("a released newer scan", async () => {
      const older = await seed("old", { status: "blocked", at: 1 });
      const newer = await seed("new", {
        status: "in_progress",
        at: 2,
        extra: { claimedBy: "agent-1" },
      });

      await tasks.release(SYSTEM_PRINCIPAL, newer);

      expect(await statusOf(newer)).toBe("pending");
      expect(await statusOf(older)).toBe("blocked");
    });

    const others: Array<[string, Record<string, unknown>]> = [
      ["cron", { originRef: "another-cron" }],
      ["repo", { repo: "acme/gadgets" }],
      ["account", { accountId: "acct-other" }],
      ["source", { source: "security-fix" }],
    ];

    for (const [what, extra] of others) {
      for (const outcome of ["fail", "complete"] as const) {
        it(`leaves another ${what}'s blocked task alone on ${outcome}()`, async () => {
          const other = await seed("other", {
            status: "blocked",
            at: 1,
            extra,
          });
          const newer = await seed("new", { status: "in_progress", at: 2 });

          await tasks[outcome](SYSTEM_PRINCIPAL, newer);

          expect(await statusOf(other)).toBe("blocked");
        });
      }
    }

    it("a task from another source with the same cron and repo", async () => {
      const older = await seed("old", { status: "blocked", at: 1 });
      const fix = await seed("fix", {
        status: "in_progress",
        at: 2,
        extra: { source: "security-fix" },
      });

      await tasks.complete(SYSTEM_PRINCIPAL, fix);

      expect(await statusOf(older)).toBe("blocked");
    });
  });

  describe("how a replacement is recorded", () => {
    it("writes TaskEvent rows, fires onTransition, closes the episode and sends the finishing task first", async () => {
      const recorder = createBlockEpisodeRecorder(prisma);
      const transitions: Transition[] = [];
      const observed = new TaskService(
        prisma,
        clock,
        record,
        undefined,
        undefined,
        async (before, after, method, actor, write) => {
          transitions.push({
            id: after.id,
            from: before?.status ?? null,
            to: after.status,
            method,
            actor,
          });
          await recorder.task(before, after, method, actor, write);
        },
      );
      const older = await seed("old", { status: "pending", at: 1 });
      const newer = await seed("new", { status: "in_progress", at: 2 });
      await observed.fail(SYSTEM_PRINCIPAL, older, "first failure");
      transitions.length = 0;
      dispatched.length = 0;

      await observed.fail(SYSTEM_PRINCIPAL, newer, "second failure");

      expect(dispatched).toEqual([
        [[newer, "blocked"]],
        [[older, "cancelled"]],
      ]);
      expect(transitions).toEqual([
        {
          id: newer,
          from: "in_progress",
          to: "blocked",
          method: "fail",
          actor: "system",
        },
        {
          id: older,
          from: "blocked",
          to: "cancelled",
          method: "replace",
          actor: "system",
        },
      ]);
      const event = await prisma.taskEvent.findFirstOrThrow({
        where: { taskId: older, field: "status", method: "replace" },
      });
      expect(event).toMatchObject({
        oldValue: "blocked",
        newValue: "cancelled",
        actor: "system",
        at: NOW,
      });
      const open = await prisma.blockEpisode.findMany({
        where: { subjectId: { startsWith: "SC-" }, endTime: null },
      });
      expect(open.map((e) => e.subjectId)).toEqual([newer]);
    });

    it("rolls the finishing write back when the replacement webhook fails", async () => {
      const failing = new TaskService(prisma, clock, async (_event, rows) => {
        if ((rows as Task[])[0]?.status === "cancelled") {
          throw new Error("receiver down");
        }
      });
      const older = await seed("old", { status: "blocked", at: 1 });
      const newer = await seed("new", { status: "in_progress", at: 2 });

      await expect(failing.complete(SYSTEM_PRINCIPAL, newer)).rejects.toThrow(
        "receiver down",
      );

      expect(await statusOf(newer)).toBe("in_progress");
      expect(await statusOf(older)).toBe("blocked");
    });
  });
});
