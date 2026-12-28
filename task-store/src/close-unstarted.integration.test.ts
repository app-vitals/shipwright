/**
 * task-store/src/close-unstarted.integration.test.ts
 *
 * TaskService.closeUnstarted (patrol-self-cleanup-3.1): a patrol whose finding
 * is gone cancels the task it filed, but only while nobody has started it.
 * The row is locked and re-checked with isUnstartedTask inside one
 * transaction, so a claim can never be overwritten by a cancel.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/close-repo";
const NOW = "2026-12-28T09:00:00.000Z";
const REASON =
  "patrol self-close: environments-scan no longer reports lockfile for org/close-repo";

describeOrSkip("TaskService.closeUnstarted (integration)", () => {
  let prisma: PrismaClient;
  let taskService: TaskService;
  let fires: Array<[string, string]>;
  let dispatched: string[][];

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    fires = [];
    dispatched = [];
    taskService = new TaskService(
      prisma,
      FixedClock(new Date(NOW)),
      async (_type, data) => {
        dispatched.push((data as Array<{ id: string }>).map((t) => t.id));
      },
      undefined,
      undefined,
      async (before, after, method) => {
        fires.push([`${before?.status}->${after.status}`, method]);
      },
    );
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function makeTask(id: string, data: Record<string, unknown> = {}) {
    return prisma.task.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT_ID,
        title: `Task ${id}`,
        status: "pending",
        repo: REPO,
        source: "environments-fix",
        ...data,
      } as never,
    });
  }

  it("cancels a pending, unclaimed task with no PR and records the reason", async () => {
    await makeTask("env-1");
    const out = await taskService.closeUnstarted(
      SYSTEM_PRINCIPAL,
      "env-1",
      REASON,
    );
    expect(out.status).toBe("cancelled");
    expect(out.note).toBe(REASON);
    expect(out.cancelledAt).toBe(NOW);

    const events = await prisma.taskEvent.findMany({
      where: { taskId: "env-1", field: "status" },
    });
    expect(events.map((e) => [e.oldValue, e.newValue, e.method])).toEqual([
      ["pending", "cancelled", "closeUnstarted"],
    ]);
    expect(fires).toEqual([["pending->cancelled", "closeUnstarted"]]);
    expect(dispatched).toEqual([["env-1"]]);
  });

  it("cancels a task created blocked for review", async () => {
    await makeTask("env-2", {
      status: "blocked",
      blockedReason: "needs-review: choose an error tracking provider",
      blockedAt: NOW,
    });
    const out = await taskService.closeUnstarted(
      SYSTEM_PRINCIPAL,
      "env-2",
      REASON,
    );
    expect(out.status).toBe("cancelled");
    expect(out.note).toBe(REASON);
  });

  const STARTED: Array<[string, Record<string, unknown>]> = [
    [
      "claimed",
      { status: "in_progress", claimedBy: "agent-1", startedAt: NOW },
    ],
    ["in_progress", { status: "in_progress", startedAt: NOW }],
    ["pr_open", { status: "pr_open", pr: 41, startedAt: NOW }],
    ["approved", { status: "approved", pr: 42, startedAt: NOW }],
    ["pending with a PR", { status: "pending", pr: 43 }],
    ["pending with a startedAt stamp", { status: "pending", startedAt: NOW }],
    [
      "blocked by a started run",
      { status: "blocked", blockedReason: "gate: dev-task missing tests" },
    ],
    [
      "review-blocked with a PR",
      { status: "blocked", blockedReason: "needs-review: q", pr: 44 },
    ],
    ["done", { status: "done" }],
    ["cancelled", { status: "cancelled" }],
  ];

  for (const [label, data] of STARTED) {
    it(`never changes a ${label} task (409)`, async () => {
      const before = await makeTask("env-x", data);
      await expect(
        taskService.closeUnstarted(SYSTEM_PRINCIPAL, "env-x", REASON),
      ).rejects.toBeInstanceOf(ConflictError);
      const after = await prisma.task.findUnique({ where: { id: "env-x" } });
      expect(after?.status).toBe(before.status);
      expect(after?.note).toBeNull();
      expect(await prisma.taskEvent.count({ where: { taskId: "env-x" } })).toBe(
        0,
      );
      expect(dispatched).toEqual([]);
    });
  }

  it("an agent token can restore a self-closed task: PATCH blocked, then unblock", async () => {
    // The route sequence patrol-close.ts uses when an error issue returns.
    const agent = { agentId: "agent-1", repos: [REPO], accountId: null };
    await makeTask("env-5");
    await taskService.closeUnstarted(agent, "env-5", REASON);
    await taskService.update(agent, "env-5", {
      status: "blocked",
      cancelledAt: null,
      note: null,
    });
    const out = await taskService.unblock(agent, "env-5");
    expect([out.status, out.cancelledAt, out.note]).toEqual([
      "pending",
      null,
      null,
    ]);
    const claimed = await taskService.claim(agent, "env-5");
    expect(claimed.status).toBe("in_progress");
  });

  it("404s on a missing task", async () => {
    await expect(
      taskService.closeUnstarted(SYSTEM_PRINCIPAL, "nope", REASON),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a claim that lands first wins and the close is refused", async () => {
    await makeTask("env-3");
    await taskService.claim(SYSTEM_PRINCIPAL, "env-3", "agent-1");
    await expect(
      taskService.closeUnstarted(SYSTEM_PRINCIPAL, "env-3", REASON),
    ).rejects.toBeInstanceOf(ConflictError);
    const after = await prisma.task.findUnique({ where: { id: "env-3" } });
    expect(after?.status).toBe("in_progress");
  });

  it("a close that lands first makes a later claim 409", async () => {
    await makeTask("env-4");
    await taskService.closeUnstarted(SYSTEM_PRINCIPAL, "env-4", REASON);
    await expect(
      taskService.claim(SYSTEM_PRINCIPAL, "env-4", "agent-1"),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("concurrent claim and close never leave a claimed task cancelled", async () => {
    for (let i = 0; i < 5; i++) {
      const id = `env-race-${i}`;
      await makeTask(id);
      const results = await Promise.allSettled([
        taskService.claim(SYSTEM_PRINCIPAL, id, "agent-1"),
        taskService.closeUnstarted(SYSTEM_PRINCIPAL, id, REASON),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const row = await prisma.task.findUnique({ where: { id } });
      if (row?.status === "cancelled") expect(row.claimedBy).toBeNull();
      else expect(row?.status).toBe("in_progress");
    }
  });
});
