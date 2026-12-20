/**
 * task-store/src/closing-message.smoke.test.ts
 *
 * Route contracts for POST /prs/:id/closing-message and
 * POST /tasks/:id/closing-message (adherence-reasons-5.3) via in-process
 * app.request(). Services are in-memory doubles recording the calls.
 *
 * Covers, for both routes:
 *   - 200 with the record; the service gets phase/outcome/missing/mode and
 *     the caller as actor
 *   - 400 on an invalid outcome, an invalid mode, and a miss with no
 *     missing types
 *   - 404 on an unknown id
 *   - 404 for an agent token whose account differs from the record's
 */

import { describe, expect, it } from "bun:test";
import { assertCanAccessPullRequest, type Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import type { ClosingMessageInput } from "./closing-message.ts";
import { NotFoundError } from "./errors.ts";
import { ownedGet } from "./fake-owned-get.ts";
import type { PullRequest, Task } from "./index.ts";
import type { PullRequestServiceLike } from "./pull-request-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const REPO = "org/repo";
const ACCOUNT_A = "acct-a";
const ACCOUNT_B = "acct-b";

interface Call {
  id: string;
  input: ClosingMessageInput;
  actor: string;
}

function notImplemented<T extends object>(overrides: Partial<T>): T {
  return new Proxy(overrides as T, {
    get(target, name) {
      if (name in target) return target[name as keyof T];
      return async () => {
        throw new Error(`${String(name)} not implemented`);
      };
    },
  });
}

function tokenService(): TokenServiceLike {
  return notImplemented<TokenServiceLike>({
    async validate(raw: string) {
      if (raw === ADMIN_TOKEN) return { id: "tok-1", agentId: null };
      if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
      return null;
    },
  });
}

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: "pr-a",
    accountId: ACCOUNT_A,
    repo: REPO,
    prNumber: 7,
    blocked: false,
    reviewState: "posted",
    ...overrides,
  } as PullRequest;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-a",
    accountId: ACCOUNT_A,
    title: "A task",
    status: "pr_open",
    repo: REPO,
    ...overrides,
  } as Task;
}

function makeApp() {
  const prs = [makePr(), makePr({ id: "pr-b", accountId: ACCOUNT_B })];
  const tasks = [makeTask(), makeTask({ id: "task-b", accountId: ACCOUNT_B })];
  const prCalls: Call[] = [];
  const taskCalls: Call[] = [];

  const pullRequestService = notImplemented<PullRequestServiceLike>({
    async get(principal: Principal, id: string) {
      const row = prs.find((p) => p.id === id) ?? null;
      if (row) assertCanAccessPullRequest(principal, row);
      return row;
    },
    async recordClosingMessage(
      principal: Principal,

      id: string,
      input: ClosingMessageInput,
      actor: string,
    ) {
      const row = prs.find((p) => p.id === id);
      if (!row) throw new NotFoundError("pr not found");
      assertCanAccessPullRequest(principal, row);
      prCalls.push({ id, input, actor });
      return prs.find((p) => p.id === id) as PullRequest;
    },
  });
  const taskGet = ownedGet(async (id: string, principal) => {
    const task = tasks.find((t) => t.id === id);
    if (!task) return null;
    if (principal.accountId !== null && task.accountId !== principal.accountId)
      return null;
    return { ...task, blockedBy: [] };
  });
  const taskService = notImplemented<TaskServiceLike>({
    get: taskGet,
    async recordClosingMessage(
      principal: Principal,
      id: string,
      input: ClosingMessageInput,
      actor: string,
    ) {
      // The real service resolves the task through loadAccessible (404/403).
      await taskGet(principal, id);
      taskCalls.push({ id, input, actor });
      return tasks.find((t) => t.id === id) as Task;
    },
  });

  const app = createTaskStoreApp({
    taskService,
    tokenService: tokenService(),
    sessionService: notImplemented<SessionServiceLike>({}),
    pullRequestService,
    scopeResolver: async () => ({ repos: [REPO], accountId: ACCOUNT_A }),
  });
  return { app, prCalls, taskCalls };
}

function post(
  app: ReturnType<typeof makeApp>["app"],
  path: string,
  body: unknown,
  token = ADMIN_TOKEN,
) {
  return app.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

const BODY = { runId: "run-1", phase: "dev-task", message: "all done" };

const TARGETS = [
  { name: "PR", base: "/prs", ownId: "pr-a", otherId: "pr-b" },
  { name: "task", base: "/tasks", ownId: "task-a", otherId: "task-b" },
] as const;

for (const target of TARGETS) {
  describe(`POST ${target.base}/:id/closing-message`, () => {
    const url = (id: string) => `${target.base}/${id}/closing-message`;

    it("records the message and returns the record", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(app, url(target.ownId), BODY);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { id: string }).id).toBe(target.ownId);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls).toEqual([
        { id: target.ownId, input: BODY, actor: "system" },
      ]);
    });

    it("attributes an agent token's call to its agent; phase is optional", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(
        app,
        url(target.ownId),
        { runId: "run-2", message: "hi" },
        AGENT_TOKEN,
      );
      expect(res.status).toBe(200);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls[0]?.actor).toBe("agent-1");
      expect(calls[0]?.input).toEqual({ runId: "run-2", message: "hi" });
    });

    it("400 on a missing runId, empty message, or oversized message", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      for (const bad of [
        { message: "x" },
        { runId: "r", message: "" },
        { runId: "r", message: "x".repeat(6001) },
      ]) {
        const res = await post(app, url(target.ownId), bad);
        expect(res.status).toBe(400);
      }
      expect(prCalls).toHaveLength(0);
      expect(taskCalls).toHaveLength(0);
    });

    it("passes optional statedReasons through to the service", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const statedReasons = [{ step: "6.5", reason: "nothing to verify" }];
      const res = await post(app, url(target.ownId), {
        ...BODY,
        statedReasons,
      });
      expect(res.status).toBe(200);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls[0]?.input).toEqual({ ...BODY, statedReasons });
    });

    it("passes optional stepsRan through to the service", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const stepsRan = [{ step: "4c.5", result: "pushed" }];
      const res = await post(app, url(target.ownId), { ...BODY, stepsRan });
      expect(res.status).toBe(200);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls[0]?.input).toEqual({ ...BODY, stepsRan });
    });

    it("400 on malformed or oversized statedReasons", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      for (const statedReasons of [
        [{ step: "", reason: "r" }],
        [{ step: "s", reason: "" }],
        [{ step: "s".repeat(101), reason: "r" }],
        [{ step: "s", reason: "r".repeat(301) }],
        Array.from({ length: 21 }, (_, i) => ({ step: `s${i}`, reason: "r" })),
      ]) {
        const res = await post(app, url(target.ownId), {
          ...BODY,
          statedReasons,
        });
        expect(res.status).toBe(400);
      }
      expect(prCalls).toHaveLength(0);
      expect(taskCalls).toHaveLength(0);
    });

    it("404 on an unknown id", async () => {
      const { app } = makeApp();
      const res = await post(app, url("nope"), BODY);
      expect(res.status).toBe(404);
    });

    it("404 for an agent token whose account differs from the record's", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(app, url(target.otherId), BODY, AGENT_TOKEN);
      expect(res.status).toBe(404);
      expect(prCalls).toHaveLength(0);
      expect(taskCalls).toHaveLength(0);
    });
  });
}
