/**
 * task-store/src/closing-message.integration.test.ts
 *
 * POST /prs/:id/closing-message and POST /tasks/:id/closing-message
 * (adherence-reasons-5.3) against a real Postgres DB: each call appends one
 * event (field "closingMessage", method "recordClosingMessage") holding the
 * run id and message, changes no other state, and 404s on a missing record.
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

const REPO = "org/cm-repo";
const ACCOUNT_A = "acct-cm-a";
const ACCOUNT_B = "acct-cm-b";
const NOW = "2026-12-11T09:00:00.000Z";

async function resetTables(prisma: PrismaClient): Promise<void> {
  await prisma.pullRequestEvent.deleteMany();
  await prisma.prFinding.deleteMany();
  await prisma.pullRequest.deleteMany();
  await prisma.taskEvent.deleteMany();
  await prisma.task.deleteMany();
}

describeOrSkip("closing-message routes (integration)", () => {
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
      await tokenService.create(SYSTEM_PRINCIPAL, "agent", "agent-cm")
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

  const BODY = { runId: "run-1", phase: "review", message: "looks good" };

  it("PR: writes one closingMessage event and changes no PR state", async () => {
    const pr = await prisma.pullRequest.create({
      data: {
        accountId: ACCOUNT_A,
        repo: REPO,
        prNumber: 101,
        reviewState: "posted",
        blocked: false,
      },
    });
    const res = await post(`/prs/${pr.id}/closing-message`, BODY, agentToken);
    expect(res.status).toBe(200);
    const events = await prisma.pullRequestEvent.findMany({
      where: { prRecordId: pr.id },
    });
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.field).toBe("closingMessage");
    expect(event?.method).toBe("recordClosingMessage");
    expect(event?.actor).toBe("agent-cm");
    expect(event?.at).toBe(NOW);
    expect(event?.oldValue).toBeNull();
    expect(JSON.parse(event?.newValue ?? "null")).toEqual(BODY);
    const after = await prisma.pullRequest.findUniqueOrThrow({
      where: { id: pr.id },
    });
    expect(after).toEqual(pr);
  });

  it("task: writes one closingMessage event and changes no task state", async () => {
    const task = await prisma.task.create({
      data: {
        id: "cm-task-1",
        accountId: ACCOUNT_A,
        title: "t",
        status: "pr_open",
        repo: REPO,
      },
    });
    const res = await post(`/tasks/${task.id}/closing-message`, {
      runId: "run-2",
      message: "done",
    });
    expect(res.status).toBe(200);
    const events = await prisma.taskEvent.findMany({
      where: { taskId: task.id },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.field).toBe("closingMessage");
    expect(events[0]?.method).toBe("recordClosingMessage");
    expect(events[0]?.actor).toBe("system");
    expect(JSON.parse(events[0]?.newValue ?? "null")).toEqual({
      runId: "run-2",
      message: "done",
    });
    const after = await prisma.task.findUniqueOrThrow({
      where: { id: task.id },
    });
    expect(after).toEqual(task);
  });

  it("stores statedReasons in the event value only", async () => {
    const task = await prisma.task.create({
      data: {
        id: "cm-task-2",
        accountId: ACCOUNT_A,
        title: "t",
        status: "pr_open",
        repo: REPO,
      },
    });
    const statedReasons = [{ step: "6.5", reason: "nothing to verify" }];
    const res = await post(`/tasks/${task.id}/closing-message`, {
      runId: "run-3",
      phase: "patch",
      message: "done",
      statedReasons,
    });
    expect(res.status).toBe(200);
    const events = await prisma.taskEvent.findMany({
      where: { taskId: task.id },
    });
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]?.newValue ?? "null")).toEqual({
      runId: "run-3",
      phase: "patch",
      message: "done",
      statedReasons,
    });
  });

  it("stores stepsRan in the event value only", async () => {
    const task = await prisma.task.create({
      data: {
        id: "cm-task-3",
        accountId: ACCOUNT_A,
        title: "t",
        status: "pr_open",
        repo: REPO,
      },
    });
    const stepsRan = [{ step: "4c.5", result: "pushed" }];
    const res = await post(`/tasks/${task.id}/closing-message`, {
      runId: "run-4",
      phase: "patch",
      message: "done",
      stepsRan,
    });
    expect(res.status).toBe(200);
    const events = await prisma.taskEvent.findMany({
      where: { taskId: task.id },
    });
    expect(JSON.parse(events[0]?.newValue ?? "null")).toEqual({
      runId: "run-4",
      phase: "patch",
      message: "done",
      stepsRan,
    });
  });

  it("404 on a missing PR or task, writing nothing", async () => {
    expect((await post("/prs/missing/closing-message", BODY)).status).toBe(404);
    expect((await post("/tasks/missing/closing-message", BODY)).status).toBe(
      404,
    );
    expect(await prisma.pullRequestEvent.count()).toBe(0);
    expect(await prisma.taskEvent.count()).toBe(0);
  });
});
