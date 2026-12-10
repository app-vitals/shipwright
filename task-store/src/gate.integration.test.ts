/**
 * task-store/src/gate.integration.test.ts
 *
 * POST /prs/:id/gate and POST /tasks/:id/gate (review-dispatch-gate-3.3)
 * against a real Postgres DB, through the real services and app:
 *   - each call appends exactly one gate event (field "gate", method
 *     "recordGate") carrying phase, outcome and missing types as JSON
 *   - report mode changes no other state: gateHold, gateMissCount, blocked,
 *     reviewState (PR) and status, blockedReason, gateMissCount (task) and
 *     updatedAt are unchanged, even after a miss
 *   - an agent token cannot record a gate on another account's record (404,
 *     no event written)
 *   - enforce mode: two concurrent misses that read the same gateMissCount
 *     give one 200 and one 409, and the 409's gate event rolls back
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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

/**
 * Wraps a real PrismaClient so that, inside every interactive `$transaction`,
 * the first `findUnique()` on `model` holds until `parties` transactions have
 * all made that read. Used by the 409 tests below to force two recordGate()
 * calls to decide from the same `gateMissCount` before either writes, so the
 * optimistic `updateMany({ where: { gateMissCount } })` guard is exercised
 * deterministically instead of depending on request timing. Calls outside a
 * transaction (the routes' scope checks) pass through untouched.
 */
function withReadBarrier(
  real: PrismaClient,
  model: "pullRequest" | "task",
  parties: number,
): PrismaClient {
  let arrived = 0;
  let release: () => void = () => {};
  const allRead = new Promise<void>((resolve) => {
    release = resolve;
  });

  const wrapTx = (tx: PrismaClient): PrismaClient => {
    const delegate = tx[model];
    const original = delegate.findUnique.bind(delegate) as (
      args: unknown,
    ) => Promise<unknown>;
    const pausing = new Proxy(delegate, {
      get(target, prop, receiver) {
        if (prop === "findUnique") {
          return async (args: unknown) => {
            const row = await original(args);
            arrived += 1;
            if (arrived >= parties) release();
            await allRead;
            return row;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === model) return pausing;
        return Reflect.get(target, prop, receiver);
      },
    });
  };

  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "$transaction") {
        return (fn: (tx: PrismaClient) => Promise<unknown>, opts?: unknown) =>
          // biome-ignore lint/suspicious/noExplicitAny: forwarding the interactive-transaction overload
          (target.$transaction as any)(
            (tx: PrismaClient) => fn(wrapTx(tx)),
            opts,
          );
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PrismaClient;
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
    adminToken = (await tokenService.create("admin")).rawToken;
    agentToken = (await tokenService.create("agent", "agent-gate")).rawToken;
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
    expect(body.gateHold).toBeNull();
    expect(body.gateMissCount).toBe(0);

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
    expect(after.gateHold).toBeNull();
    expect(after.gateMissCount).toBe(0);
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
    expect(body.gateMissCount).toBe(0);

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
    adminToken = (await tokenService.create("admin")).rawToken;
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

  it("review first miss sets reviewState pending, bumps the count and writes gate + field events", async () => {
    const pr = await makePr(201, "posted");
    const res = await post(`/prs/${pr.id}/gate`, reviewMiss);
    expect(res.status).toBe(200);

    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.reviewState).toBe("pending");
    expect(after.gateMissCount).toBe(1);
    expect(after.blocked).toBe(false);
    expect(after.gateHold).toBeNull();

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
    expect(events.find((e) => e.field === "gateMissCount")?.newValue).toBe("1");
  });

  it("review second consecutive miss blocks with a reason naming phase and type", async () => {
    const pr = await makePr(202, "posted");
    await post(`/prs/${pr.id}/gate`, reviewMiss);
    const res = await post(`/prs/${pr.id}/gate`, reviewMiss);
    expect(res.status).toBe(200);

    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.blocked).toBe(true);
    expect(after.blockedReason).toContain("review");
    expect(after.blockedReason).toContain("shipwright:code-reviewer");
    expect(after.gateMissCount).toBe(2);
    const reasonEvent = await prisma.pullRequestEvent.findFirst({
      where: { prRecordId: pr.id, field: "blockedReason" },
    });
    expect(reasonEvent?.newValue).toBe(after.blockedReason);
  });

  it("a pass after one miss resets the count and clears the hold", async () => {
    const pr = await makePr(203, "posted");
    await post(`/prs/${pr.id}/gate`, devMiss);
    const held = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(held.gateHold).toContain("dev-task");
    expect(held.blocked).toBe(false);
    expect(held.gateMissCount).toBe(1);

    await post(`/prs/${pr.id}/gate`, {
      phase: "dev-task",
      outcome: "pass",
      mode: "enforce",
    });
    const cleared = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(cleared.gateHold).toBeNull();
    expect(cleared.gateMissCount).toBe(0);

    // The next miss is a first miss again, not a second.
    await post(`/prs/${pr.id}/gate`, reviewMiss);
    const again = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(again.blocked).toBe(false);
    expect(again.gateMissCount).toBe(1);
  });

  it("task: first dev-task miss holds the PR; second blocks the task; pass resets", async () => {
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

    expect((await post(`/tasks/${task.id}/gate`, devMiss)).status).toBe(200);
    let t = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    let p = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(t.gateMissCount).toBe(1);
    expect(t.status).toBe("pr_open");
    expect(p.gateHold).toContain("shipwright:spec-compliance");
    expect(p.blocked).toBe(false);
    expect(p.state).toBe("open");
    expect(
      await prisma.pullRequestEvent.count({
        where: { prRecordId: pr.id, field: "gateHold" },
      }),
    ).toBe(1);

    await post(`/tasks/${task.id}/gate`, devMiss);
    t = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(t.status).toBe("blocked");
    expect(t.blockedReason).toContain("dev-task");
    expect(t.blockedReason).toContain("shipwright:spec-compliance");
    expect(t.gateMissCount).toBe(2);

    await post(`/tasks/${task.id}/gate`, {
      phase: "dev-task",
      outcome: "pass",
      mode: "enforce",
    });
    t = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    p = await prisma.pullRequest.findUniqueOrThrow({ where: { id: pr.id } });
    expect(t.gateMissCount).toBe(0);
    expect(p.gateHold).toBeNull();
  });

  it("task without a PR still counts and writes events on a first miss", async () => {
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
    expect(t.gateMissCount).toBe(1);
    expect(t.status).toBe("in_progress");
    expect(await prisma.taskEvent.count({ where: { taskId: task.id } })).toBe(
      2,
    );
  });

  it("exempt in enforce mode changes no state", async () => {
    const pr = await makePr(205, "posted");
    await post(`/prs/${pr.id}/gate`, reviewMiss);
    await post(`/prs/${pr.id}/gate`, {
      phase: "review",
      outcome: "exempt",
      mode: "enforce",
      reason: "silent",
    });
    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.gateMissCount).toBe(1);
    expect(after.blocked).toBe(false);
  });

  // An app whose services see `withReadBarrier(prisma, model, 2)`: two gate
  // calls on it both read the record before either writes.
  function barrierPost(model: "pullRequest" | "task") {
    const clock = FixedClock(new Date(NOW));
    const gated = withReadBarrier(prisma, model, 2);
    const barrierApp = createTaskStoreApp({
      taskService: new TaskService(gated, clock),
      tokenService: new TaskTokenService(prisma),
      pullRequestService: new PullRequestService(gated, clock),
      sessionService: new SessionService(prisma, clock),
      scopeResolver: async () => ({ repos: [REPO], accountId: ACCOUNT_A }),
    });
    return (path: string, body: unknown) =>
      barrierApp.request(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
  }

  it("PR: two concurrent misses from the same count give one 200 and one 409, with no lost miss", async () => {
    const pr = await makePr(206, "posted");
    const send = barrierPost("pullRequest");

    const statuses = (
      await Promise.all([
        send(`/prs/${pr.id}/gate`, reviewMiss),
        send(`/prs/${pr.id}/gate`, reviewMiss),
      ])
    )
      .map((r) => r.status)
      .sort();
    expect(statuses).toEqual([200, 409]);

    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after.gateMissCount).toBe(1);
    expect(after.blocked).toBe(false);
    expect(after.reviewState).toBe("pending");
    // The 409's gate event rolled back with its transaction.
    expect(
      await prisma.pullRequestEvent.count({
        where: { prRecordId: pr.id, field: "gate" },
      }),
    ).toBe(1);
    expect(
      await prisma.pullRequestEvent.count({
        where: { prRecordId: pr.id, field: "gateMissCount" },
      }),
    ).toBe(1);
  });

  it("task: two concurrent misses from the same count give one 200 and one 409, with no lost miss", async () => {
    const task = await prisma.task.create({
      data: {
        id: "gate-enf-race",
        accountId: ACCOUNT_A,
        title: "t",
        status: "in_progress",
        repo: REPO,
      },
    });
    const send = barrierPost("task");

    const statuses = (
      await Promise.all([
        send(`/tasks/${task.id}/gate`, devMiss),
        send(`/tasks/${task.id}/gate`, devMiss),
      ])
    )
      .map((r) => r.status)
      .sort();
    expect(statuses).toEqual([200, 409]);

    const after = await prisma.task.findUniqueOrThrow({
      where: { id: task.id },
    });
    expect(after.gateMissCount).toBe(1);
    expect(after.status).toBe("in_progress");
    expect(
      await prisma.taskEvent.count({
        where: { taskId: task.id, field: "gate" },
      }),
    ).toBe(1);
    expect(
      await prisma.taskEvent.count({
        where: { taskId: task.id, field: "gateMissCount" },
      }),
    ).toBe(1);
  });
});
