/**
 * task-store/src/unblock-symmetric.integration.test.ts
 *
 * A PR counts as blocked when pr.blocked is set or any linked task is blocked,
 * so unblock must clear both sides whichever entry point is used:
 * PullRequestService.unblock() also unblocks every blocked linked task
 * (destination inferred), and TaskService.unblock() also clears a blocked
 * linked PR record — in one transaction, with events and after-commit
 * transition callbacks on both sides.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { ConflictError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/unblock-repo";

describeOrSkip("symmetric unblock (integration)", () => {
  let prisma: PrismaClient;
  let taskService: TaskService;
  let prService: PullRequestService;
  let taskFires: Array<[string, string]>;
  let prFires: Array<[string, string]>;
  let dispatched: string[][];

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    const clock = FixedClock(new Date("2026-07-21T09:00:00.000Z"));
    taskFires = [];
    prFires = [];
    dispatched = [];
    prService = new PullRequestService(
      prisma,
      clock,
      undefined,
      async (before, after, method) => {
        prFires.push([`${before?.blocked}->${after.blocked}`, method]);
      },
    );
    taskService = new TaskService(
      prisma,
      clock,
      async (_type, data) => {
        dispatched.push((data as Array<{ id: string }>).map((t) => t.id));
      },
      prService,
      undefined,
      async (before, after, method) => {
        taskFires.push([`${before?.status}->${after.status}`, method]);
      },
    );
    prService.setLinkedTaskUnblocker(taskService);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function makePr(
    blocked: boolean,
    state: "open" | "merged" | "closed" = "open",
    prNumber = 7,
  ) {
    return prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: REPO,
        prNumber,
        state,
        blocked,
        blockedReason: blocked ? "stuck" : null,
      },
    });
  }

  async function makeTask(id: string, blocked: boolean, pr: number | null = 7) {
    return prisma.task.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT_ID,
        title: id,
        status: blocked ? "blocked" : "pr_open",
        blockedReason: blocked ? "stuck" : null,
        blockedAt: blocked ? "2026-07-21T08:00:00.000Z" : null,
        repo: REPO,
        pr,
      },
    });
  }

  it("PR entry: unblocks the PR and its blocked task together, with events and callbacks on both sides", async () => {
    const pr = await makePr(true);
    await makeTask("T-1", true);

    const result = await prService.unblock(SYSTEM_PRINCIPAL, pr.id);

    expect(result.blocked).toBe(false);
    const task = await prisma.task.findUniqueOrThrow({ where: { id: "T-1" } });
    expect(task.status).toBe("pr_open");
    expect(task.blockedReason).toBeNull();
    expect(
      await prisma.taskEvent.count({
        where: { taskId: "T-1", method: "unblock" },
      }),
    ).toBeGreaterThan(0);
    expect(
      await prisma.pullRequestEvent.count({
        where: { prRecordId: pr.id, method: "unblock" },
      }),
    ).toBeGreaterThan(0);
    expect(prFires).toEqual([["true->false", "unblock"]]);
    expect(taskFires).toEqual([["blocked->pr_open", "unblock"]]);
    expect(dispatched).toEqual([["T-1"]]);
  });

  it("task entry: unblocks the task and its blocked PR record together", async () => {
    const pr = await makePr(true);
    await makeTask("T-1", true);

    const task = await taskService.unblock(SYSTEM_PRINCIPAL, "T-1");

    expect(task.status).toBe("pr_open");
    const row = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(row.blocked).toBe(false);
    expect(row.blockedReason).toBeNull();
    expect(
      await prisma.pullRequestEvent.count({
        where: { prRecordId: pr.id, method: "unblock" },
      }),
    ).toBeGreaterThan(0);
    expect(prFires).toEqual([["true->false", "unblock"]]);
    expect(taskFires).toEqual([["blocked->pr_open", "unblock"]]);
  });

  it("PR entry: a bundle unblocks every blocked task, leaving other PRs' tasks alone", async () => {
    const pr = await makePr(true);
    await makeTask("T-1", true);
    await makeTask("T-2", true);
    await makeTask("T-3", false);
    await makeTask("T-other", true, 99);

    await prService.unblock(SYSTEM_PRINCIPAL, pr.id);

    const rows = await prisma.task.findMany({ orderBy: { id: "asc" } });
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      ["T-1", "pr_open"],
      ["T-2", "pr_open"],
      ["T-3", "pr_open"],
      ["T-other", "blocked"],
    ]);
    expect(taskFires).toHaveLength(2);
  });

  it("PR entry: only a linked task is blocked (PR itself is not) still succeeds", async () => {
    const pr = await makePr(false);
    await makeTask("T-1", true);

    const result = await prService.unblock(SYSTEM_PRINCIPAL, pr.id);

    expect(result.id).toBe(pr.id);
    expect(
      (await prisma.task.findUniqueOrThrow({ where: { id: "T-1" } })).status,
    ).toBe("pr_open");
    expect(prFires).toEqual([]);
    expect(taskFires).toEqual([["blocked->pr_open", "unblock"]]);
  });

  it("task entry: only the task is blocked leaves the unblocked PR record untouched", async () => {
    const pr = await makePr(false);
    await makeTask("T-1", true);

    await taskService.unblock(SYSTEM_PRINCIPAL, "T-1");

    expect(
      await prisma.pullRequestEvent.count({ where: { prRecordId: pr.id } }),
    ).toBe(0);
    expect(prFires).toEqual([]);
  });

  it("PR entry: only the PR is blocked (no linked task) behaves as before", async () => {
    const pr = await makePr(true);

    const result = await prService.unblock(SYSTEM_PRINCIPAL, pr.id);

    expect(result.blocked).toBe(false);
    expect(prFires).toEqual([["true->false", "unblock"]]);
    expect(taskFires).toEqual([]);
  });

  it("task entry: a task with no pr behaves as before", async () => {
    await makePr(true);
    await prisma.task.create({
      data: {
        id: "T-nopr",
        accountId: DEFAULT_ACCOUNT_ID,
        title: "no pr",
        status: "blocked",
        blockedReason: "stuck",
        repo: REPO,
      },
    });

    const task = await taskService.unblock(SYSTEM_PRINCIPAL, "T-nopr");

    expect(task.status).toBe("pending");
    expect(
      (await prisma.pullRequest.findFirstOrThrow({ where: { repo: REPO } }))
        .blocked,
    ).toBe(true);
  });

  it("is still a 409 when nothing on either side is blocked", async () => {
    const pr = await makePr(false);
    await makeTask("T-1", false);

    await expect(
      prService.unblock(SYSTEM_PRINCIPAL, pr.id),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      taskService.unblock(SYSTEM_PRINCIPAL, "T-1"),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("task entry stays 409 when the task is not blocked even if the PR is", async () => {
    const pr = await makePr(true);
    await makeTask("T-1", false);

    await expect(
      taskService.unblock(SYSTEM_PRINCIPAL, "T-1"),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(
      (await prisma.pullRequest.findUniqueOrThrow({ where: { id: pr.id } }))
        .blocked,
    ).toBe(true);
  });

  it("PR entry: a linked task of a PR closed without merging fails the whole unblock (rolled back)", async () => {
    const pr = await makePr(true, "closed");
    await makeTask("T-1", true);

    await expect(
      prService.unblock(SYSTEM_PRINCIPAL, pr.id),
    ).rejects.toBeInstanceOf(ConflictError);

    expect(
      (await prisma.pullRequest.findUniqueOrThrow({ where: { id: pr.id } }))
        .blocked,
    ).toBe(true);
    expect(
      (await prisma.task.findUniqueOrThrow({ where: { id: "T-1" } })).status,
    ).toBe("blocked");
    expect(prFires).toEqual([]);
    expect(taskFires).toEqual([]);
  });

  it("PR entry: a merged PR's linked task lands in merged", async () => {
    const pr = await makePr(true, "merged");
    await makeTask("T-1", true);

    await prService.unblock(SYSTEM_PRINCIPAL, pr.id);

    expect(
      (await prisma.task.findUniqueOrThrow({ where: { id: "T-1" } })).status,
    ).toBe("merged");
  });
});
