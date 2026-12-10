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
