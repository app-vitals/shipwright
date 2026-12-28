/**
 * task-store/src/gate.integration.test.ts
 *
 * POST /prs/:id/gate and POST /tasks/:id/gate (review-dispatch-gate-3.3)
 * against a real Postgres DB, through the real services and app:
 *   - each call appends exactly one gate event (field "gate", method
 *     "recordGate") carrying phase, outcome and missing types as JSON
 *   - report mode changes no other state: blocked, blockedReason,
 *     reviewState (PR) and status, blockedReason (task) and
 *     updatedAt are unchanged, even after a miss
 *   - an agent token cannot record a gate on another account's record (404,
 *     no event written)
 *   - enforce mode: the miss count is derived from gate events; misses use
 *     the regular blocked/blockedReason state; concurrent calls serialize
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { FixedClock } from "./clock.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/gate-repo";
const ACCOUNT_A = "acct-gate-a";
const ACCOUNT_B = "acct-gate-b";
const NOW = "2026-12-11T09:00:00.000Z";

async function resetTables(prisma: PrismaClient): Promise<void> {
  await prisma.pullRequestEvent.deleteMany();
  await prisma.prFinding.deleteMany();
  await prisma.pullRequest.deleteMany();
  await prisma.taskEvent.deleteMany();
  await prisma.task.deleteMany();
}

describeOrSkip("required-dispatch gate routes (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createTaskStoreApp>;
  let adminToken: string;
  let agentToken: string;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskToken.deleteMany();
    await resetTables(prisma);
    const clock = FixedClock(new Date(NOW));
    const tokenService = new TaskTokenService(prisma);
    adminToken = (await tokenService.create(SYSTEM_PRINCIPAL, "admin"))
      .rawToken;
    agentToken = (
      await tokenService.create(SYSTEM_PRINCIPAL, "agent", "agent-gate")
    ).rawToken;
    app = createTaskStoreApp({
      taskService: new TaskService(prisma, clock),
      tokenService,
      pullRequestService: new PullRequestService(prisma, clock),
      sessionService: new SessionService(prisma, clock),
      scopeResolver: async () => ({ repos: [REPO], accountId: ACCOUNT_A }),
    });
  });

  afterEach(async () => {
    await resetTables(prisma);
    await prisma.$disconnect();
  });

  function post(path: string, body: unknown, token = adminToken) {
    return app.request(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  const MISS = {
    phase: "review",
    outcome: "miss",
    missing: ["shipwright:code-reviewer", "shipwright:finding-verifier"],
    mode: "report",
  };

  it("PR: a miss writes one gate event and changes no PR state", async () => {
    const pr = await prisma.pullRequest.create({
      data: {
        accountId: ACCOUNT_A,
        repo: REPO,
        prNumber: 101,
        reviewState: "posted",
        blocked: false,
      },
    });

    const res = await post(`/prs/${pr.id}/gate`, MISS, agentToken);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBe(pr.id);
    expect(body.blocked).toBe(false);

    const events = await prisma.pullRequestEvent.findMany({
      where: { prRecordId: pr.id },
    });
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.field).toBe("gate");
    expect(event?.method).toBe("recordGate");
    expect(event?.actor).toBe("agent-gate");
    expect(event?.at).toBe(NOW);
    expect(event?.oldValue).toBeNull();
    expect(JSON.parse(event?.newValue ?? "null")).toEqual(MISS);

    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after).toEqual(pr);
    expect(after.blocked).toBe(false);
    expect(after.reviewState).toBe("posted");
  });

  it("task: a miss writes one gate event and changes no task state", async () => {
    const task = await prisma.task.create({
      data: {
        id: "gate-task-1",
        accountId: ACCOUNT_A,
        title: "gated",
        status: "pr_open",
        repo: REPO,
      },
    });

    const res = await post(`/tasks/${task.id}/gate`, {
      ...MISS,
      phase: "dev-task",
      missing: ["shipwright:spec-compliance"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBe(task.id);
    expect(body.status).toBe("pr_open");

    const events = await prisma.taskEvent.findMany({
      where: { taskId: task.id },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.field).toBe("gate");
    expect(events[0]?.actor).toBe("system");
    expect(JSON.parse(events[0]?.newValue ?? "null")).toEqual({
      phase: "dev-task",
      outcome: "miss",
      missing: ["shipwright:spec-compliance"],
      mode: "report",
    });

    const after = await prisma.task.findUniqueOrThrow({
      where: { id: task.id },
    });
    expect(after).toEqual(task);
  });

  it("each call appends its own event (pass, exempt)", async () => {
    const pr = await prisma.pullRequest.create({
      data: { accountId: ACCOUNT_A, repo: REPO, prNumber: 102 },
    });
    expect(
      (await post(`/prs/${pr.id}/gate`, { phase: "review", outcome: "pass" }))
        .status,
    ).toBe(200);
    expect(
      (
        await post(`/prs/${pr.id}/gate`, {
          phase: "review",
          outcome: "exempt",
          reason: "silent",
        })
      ).status,
    ).toBe(200);

    const events = await prisma.pullRequestEvent.findMany({
      where: { prRecordId: pr.id },
      orderBy: { createdAt: "asc" },
    });
    expect(events.map((e) => JSON.parse(e.newValue ?? "null"))).toEqual([
      { phase: "review", outcome: "pass", missing: [], mode: "report" },
      {
        phase: "review",
        outcome: "exempt",
        missing: [],
        mode: "report",
        reason: "silent",
      },
    ]);
  });

  it("an agent token gets 404 on another account's PR and task, with no event", async () => {
    const pr = await prisma.pullRequest.create({
      data: { accountId: ACCOUNT_B, repo: REPO, prNumber: 103 },
    });
    const task = await prisma.task.create({
      data: {
        id: "gate-task-other",
        accountId: ACCOUNT_B,
        title: "other account",
        status: "pr_open",
        repo: REPO,
      },
    });

    expect((await post(`/prs/${pr.id}/gate`, MISS, agentToken)).status).toBe(
      404,
    );
    expect(
      (await post(`/tasks/${task.id}/gate`, MISS, agentToken)).status,
    ).toBe(404);
    expect(await prisma.pullRequestEvent.count()).toBe(0);
    expect(await prisma.taskEvent.count()).toBe(0);
  });

  it("404s on an unknown id", async () => {
    expect((await post("/prs/missing-pr/gate", MISS)).status).toBe(404);
    expect((await post("/tasks/missing-task/gate", MISS)).status).toBe(404);
  });
});

describeOrSkip("required-dispatch gate enforce mode (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createTaskStoreApp>;
  let adminToken: string;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskToken.deleteMany();
    await resetTables(prisma);
    const clock = FixedClock(new Date(NOW));
    const tokenService = new TaskTokenService(prisma);
    adminToken = (await tokenService.create(SYSTEM_PRINCIPAL, "admin"))
      .rawToken;
    app = createTaskStoreApp({
      taskService: new TaskService(prisma, clock),
      tokenService,
      pullRequestService: new PullRequestService(prisma, clock),
      sessionService: new SessionService(prisma, clock),
      scopeResolver: async () => ({ repos: [REPO], accountId: ACCOUNT_A }),
    });
  });

  afterEach(async () => {
    await resetTables(prisma);
    await prisma.$disconnect();
  });

  function post(path: string, body: unknown) {
    return app.request(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  const reviewMiss = {
    phase: "review",
    outcome: "miss",
    missing: ["shipwright:code-reviewer"],
    mode: "enforce",
  };
  const devMiss = {
    phase: "dev-task",
    outcome: "miss",
    missing: ["shipwright:spec-compliance"],
    mode: "enforce",
  };

  async function makePr(prNumber: number, reviewState: "posted" | "pending") {
    return prisma.pullRequest.create({
      data: { accountId: ACCOUNT_A, repo: REPO, prNumber, reviewState },
    });
  }

  it("review first miss sets reviewState pending and writes gate + field events", async () => {
    const pr = await makePr(201, "posted");
    const res = await post(`/prs/${pr.id}/gate`, reviewMiss);
    expect(res.status).toBe(200);
    // The response carries the derived count the agent's reaction reads.
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.gateMissCount).toBe(1);
    expect(body.reviewState).toBe("pending");

    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.reviewState).toBe("pending");
    expect(after.blocked).toBe(false);

    const events = await prisma.pullRequestEvent.findMany({
      where: { prRecordId: pr.id },
      orderBy: { createdAt: "asc" },
    });
    const gate = events.find((e) => e.field === "gate");
    expect(JSON.parse(gate?.newValue ?? "null")).toEqual(reviewMiss);
    const rs = events.find((e) => e.field === "reviewState");
    expect(rs?.oldValue).toBe("posted");
    expect(rs?.newValue).toBe("pending");
    expect(rs?.method).toBe("recordGate");
  });

  it("review second consecutive miss blocks with a reason naming phase and type", async () => {
    const pr = await makePr(202, "posted");
    await post(`/prs/${pr.id}/gate`, reviewMiss);
    const res = await post(`/prs/${pr.id}/gate`, reviewMiss);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).gateMissCount).toBe(
      2,
    );

    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.blocked).toBe(true);
    expect(after.blockedReason).toContain("review");
    expect(after.blockedReason).toContain("shipwright:code-reviewer");
    expect(after.blockedAt).toBe(NOW);
    const reasonEvent = await prisma.pullRequestEvent.findFirst({
      where: { prRecordId: pr.id, field: "blockedReason" },
    });
    expect(reasonEvent?.newValue).toBe(after.blockedReason);
  });

  it("PR: dev-task first miss blocks with a gate: reason; a pass clears it and resets the count", async () => {
    const pr = await makePr(203, "posted");
    await post(`/prs/${pr.id}/gate`, devMiss);
    const held = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(held.blocked).toBe(true);
    expect(held.blockedReason).toBe(
      "gate: dev-task missing shipwright:spec-compliance",
    );
    expect(held.blockedAt).toBe(NOW);

    await post(`/prs/${pr.id}/gate`, {
      phase: "dev-task",
      outcome: "pass",
      mode: "enforce",
    });
    const cleared = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(cleared.blocked).toBe(false);
    expect(cleared.blockedReason).toBeNull();
    expect(cleared.blockedAt).toBeNull();

    // The next miss is a first miss again, not a second.
    await post(`/prs/${pr.id}/gate`, reviewMiss);
    const again = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(again.blocked).toBe(false);
    expect(again.reviewState).toBe("pending");
  });

  it("PR: a pass does not clear a block whose reason lacks the gate: prefix", async () => {
    const pr = await prisma.pullRequest.create({
      data: {
        accountId: ACCOUNT_A,
        repo: REPO,
        prNumber: 210,
        blocked: true,
        blockedReason: "skip auto-block: three skips",
      },
    });
    await post(`/prs/${pr.id}/gate`, {
      phase: "review",
      outcome: "pass",
      mode: "enforce",
    });
    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.blocked).toBe(true);
    expect(after.blockedReason).toBe("skip auto-block: three skips");
  });

  it("task: first dev-task miss blocks the PR; second blocks the task; pass clears the PR block", async () => {
    const pr = await makePr(204, "posted");
    const task = await prisma.task.create({
      data: {
        id: "gate-enf-task",
        accountId: ACCOUNT_A,
        title: "t",
        status: "pr_open",
        repo: REPO,
        pr: 204,
      },
    });

    const first = await post(`/tasks/${task.id}/gate`, devMiss);
    expect(first.status).toBe(200);
    // Derived count on the response: 1 marks the first miss for the agent.
    expect(
      ((await first.json()) as Record<string, unknown>).gateMissCount,
    ).toBe(1);
    let t = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    let p = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(t.status).toBe("pr_open");
    expect(p.blocked).toBe(true);
    expect(p.blockedReason).toBe(
      "gate: dev-task missing shipwright:spec-compliance",
    );
    expect(p.state).toBe("open");
    expect(
      await prisma.pullRequestEvent.count({
        where: { prRecordId: pr.id, field: "blocked" },
      }),
    ).toBe(1);

    const second = await post(`/tasks/${task.id}/gate`, devMiss);
    expect(
      ((await second.json()) as Record<string, unknown>).gateMissCount,
    ).toBe(2);
    t = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    p = await prisma.pullRequest.findUniqueOrThrow({ where: { id: pr.id } });
    expect(t.status).toBe("blocked");
    expect(t.blockedReason).toContain("dev-task");
    expect(t.blockedReason).toContain("shipwright:spec-compliance");
    expect(p.blocked).toBe(true);
    expect(p.blockedReason).toBe(t.blockedReason);

    await post(`/tasks/${task.id}/gate`, {
      phase: "dev-task",
      outcome: "pass",
      mode: "enforce",
    });
    p = await prisma.pullRequest.findUniqueOrThrow({ where: { id: pr.id } });
    expect(p.blocked).toBe(false);
    expect(p.blockedReason).toBeNull();
  });

  it("task: a pass does not clear a PR block whose reason lacks the gate: prefix", async () => {
    const pr = await prisma.pullRequest.create({
      data: {
        accountId: ACCOUNT_A,
        repo: REPO,
        prNumber: 211,
        blocked: true,
        blockedReason: "ci failing",
      },
    });
    const task = await prisma.task.create({
      data: {
        id: "gate-enf-nogate",
        accountId: ACCOUNT_A,
        title: "t",
        status: "pr_open",
        repo: REPO,
        pr: 211,
      },
    });
    await post(`/tasks/${task.id}/gate`, {
      phase: "dev-task",
      outcome: "pass",
      mode: "enforce",
    });
    const p = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(p.blocked).toBe(true);
    expect(p.blockedReason).toBe("ci failing");
  });

  it("task without a PR still writes events on a first miss", async () => {
    const task = await prisma.task.create({
      data: {
        id: "gate-enf-nopr",
        accountId: ACCOUNT_A,
        title: "t",
        status: "in_progress",
        repo: REPO,
      },
    });
    expect((await post(`/tasks/${task.id}/gate`, devMiss)).status).toBe(200);
    const t = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(t.status).toBe("in_progress");
    expect(await prisma.taskEvent.count({ where: { taskId: task.id } })).toBe(
      1,
    );
  });

  it("exempt in enforce mode changes no state and does not reset the streak", async () => {
    const pr = await makePr(205, "posted");
    await post(`/prs/${pr.id}/gate`, reviewMiss);
    await post(`/prs/${pr.id}/gate`, {
      phase: "review",
      outcome: "exempt",
      mode: "enforce",
      reason: "silent",
    });
    let after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.blocked).toBe(false);
    await post(`/prs/${pr.id}/gate`, reviewMiss);
    after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.blocked).toBe(true);
  });

  it("PR: two concurrent misses serialize, so none is lost and the second blocks", async () => {
    const pr = await makePr(206, "posted");
    const statuses = (
      await Promise.all([
        post(`/prs/${pr.id}/gate`, reviewMiss),
        post(`/prs/${pr.id}/gate`, reviewMiss),
      ])
    ).map((r) => r.status);
    expect(statuses).toEqual([200, 200]);

    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.blocked).toBe(true);
    expect(
      await prisma.pullRequestEvent.count({
        where: { prRecordId: pr.id, field: "gate" },
      }),
    ).toBe(2);
  });

  it("task: two concurrent misses serialize, so none is lost and the second blocks the task", async () => {
    const task = await prisma.task.create({
      data: {
        id: "gate-enf-race",
        accountId: ACCOUNT_A,
        title: "t",
        status: "in_progress",
        repo: REPO,
      },
    });
    const statuses = (
      await Promise.all([
        post(`/tasks/${task.id}/gate`, devMiss),
        post(`/tasks/${task.id}/gate`, devMiss),
      ])
    ).map((r) => r.status);
    expect(statuses).toEqual([200, 200]);

    const after = await prisma.task.findUniqueOrThrow({
      where: { id: task.id },
    });
    expect(after.status).toBe("blocked");
    expect(
      await prisma.taskEvent.count({
        where: { taskId: task.id, field: "gate" },
      }),
    ).toBe(2);
  });
});
