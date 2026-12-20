/**
 * task-store/src/gate.smoke.test.ts
 *
 * Route contracts for POST /prs/:id/gate and POST /tasks/:id/gate
 * (review-dispatch-gate-3.3) via in-process app.request(). The PR and task
 * services are in-memory doubles that record the gate calls they receive.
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
import { NotFoundError } from "./errors.ts";
import { ownedGet } from "./fake-owned-get.ts";
import type { GateOutcomeInput } from "./gate.ts";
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

interface GateCall {
  id: string;
  input: GateOutcomeInput;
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
  const prCalls: GateCall[] = [];
  const taskCalls: GateCall[] = [];

  const pullRequestService = notImplemented<PullRequestServiceLike>({
    async get(principal: Principal, id: string) {
      const row = prs.find((p) => p.id === id) ?? null;
      if (row) assertCanAccessPullRequest(principal, row);
      return row;
    },
    async recordGate(
      principal: Principal,
      id: string,
      input: GateOutcomeInput,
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
    async recordGate(
      principal: Principal,
      id: string,
      input: GateOutcomeInput,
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

const MISS = {
  phase: "review",
  outcome: "miss",
  missing: ["shipwright:code-reviewer"],
  mode: "report",
};

const TARGETS = [
  { name: "PR", base: "/prs", ownId: "pr-a", otherId: "pr-b" },
  { name: "task", base: "/tasks", ownId: "task-a", otherId: "task-b" },
] as const;

for (const target of TARGETS) {
  describe(`POST ${target.base}/:id/gate`, () => {
    it("records the outcome and returns the record", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(app, `${target.base}/${target.ownId}/gate`, MISS);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { id: string };
      expect(body.id).toBe(target.ownId);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls).toEqual([
        {
          id: target.ownId,
          input: {
            phase: "review",
            outcome: "miss",
            missing: ["shipwright:code-reviewer"],
            mode: "report",
          },
          actor: "system",
        },
      ]);
    });

    it("attributes an agent token's call to its agent", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(
        app,
        `${target.base}/${target.ownId}/gate`,
        { phase: "dev-task", outcome: "exempt", reason: "silent" },
        AGENT_TOKEN,
      );
      expect(res.status).toBe(200);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls[0]?.actor).toBe("agent-1");
      // missing defaults to [] and mode to report when omitted.
      expect(calls[0]?.input).toEqual({
        phase: "dev-task",
        outcome: "exempt",
        missing: [],
        mode: "report",
        reason: "silent",
      });
    });

    it("accepts and passes statedReasons through; omitting them still succeeds", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const statedReasons = [
        { step: "shipwright:code-reviewer", reason: "skipped" },
      ];
      const res = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        statedReasons,
      });
      expect(res.status).toBe(200);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls[0]?.input).toMatchObject({ statedReasons });
      const bare = await post(app, `${target.base}/${target.ownId}/gate`, MISS);
      expect(bare.status).toBe(200);
      expect(calls[1]?.input).not.toHaveProperty("statedReasons");
    });

    it("accepts and passes stepsRan through; rejects an over-long result", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const stepsRan = [{ step: "9.5", result: "no unaddressed findings" }];
      const res = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        stepsRan,
      });
      expect(res.status).toBe(200);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls[0]?.input).toMatchObject({ stepsRan });
      const bad = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        stepsRan: [{ step: "s", result: "x".repeat(301) }],
      });
      expect(bad.status).toBe(400);
    });

    it("rejects an over-long stated reason", async () => {
      const { app } = makeApp();
      const res = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        statedReasons: [{ step: "s", reason: "x".repeat(301) }],
      });
      expect(res.status).toBe(400);
    });

    it("passes an optional runId through to the service", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        runId: "run-1",
      });
      expect(res.status).toBe(200);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls[0]?.input).toMatchObject({ runId: "run-1" });
    });

    it("accepts a call without runId and leaves it out of the input", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(app, `${target.base}/${target.ownId}/gate`, MISS);
      expect(res.status).toBe(200);
      const calls = target.name === "PR" ? prCalls : taskCalls;
      expect(calls[0]?.input).not.toHaveProperty("runId");
    });

    it("400s on an invalid outcome", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        outcome: "maybe",
      });
      expect(res.status).toBe(400);
      expect([...prCalls, ...taskCalls]).toHaveLength(0);
    });

    it("400s on an unknown mode", async () => {
      const { app } = makeApp();
      const res = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        mode: "audit",
      });
      expect(res.status).toBe(400);
    });

    it("accepts enforce mode and passes it to the service", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        mode: "enforce",
      });
      expect(res.status).toBe(200);
      const calls = [...prCalls, ...taskCalls];
      expect(calls).toHaveLength(1);
      expect(calls[0]?.input.mode).toBe("enforce");
    });

    it("400s on a miss with no missing types", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(app, `${target.base}/${target.ownId}/gate`, {
        ...MISS,
        missing: [],
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(
        "missing",
      );
      expect([...prCalls, ...taskCalls]).toHaveLength(0);
    });

    it("404s on an unknown id", async () => {
      const { app } = makeApp();
      const res = await post(app, `${target.base}/nope/gate`, MISS);
      expect(res.status).toBe(404);
    });

    it("404s when an agent token's account differs from the record's", async () => {
      const { app, prCalls, taskCalls } = makeApp();
      const res = await post(
        app,
        `${target.base}/${target.otherId}/gate`,
        MISS,
        AGENT_TOKEN,
      );
      expect(res.status).toBe(404);
      expect([...prCalls, ...taskCalls]).toHaveLength(0);
    });
  });
}
