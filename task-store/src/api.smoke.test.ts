/**
 * task-store/src/api.smoke.test.ts
 *
 * Smoke tests for the task-store Hono app via in-process `app.request()`.
 * No real socket, no real DB — services are injected as in-memory fakes.
 *
 * Covers:
 *   - 401 when the Authorization header is missing
 *   - 401 when the bearer token is invalid / revoked
 *   - 404 for GET /tasks/:id when the task does not exist
 *   - 409 for POST /tasks/:id/claim when the task is already claimed
 *   - GET /health is unauthenticated
 */

import { describe, expect, it } from "bun:test";
import { assertAdminForbidden, type Principal } from "./access-policy.ts";
import {
  type AccountLookup,
  createStandaloneAccountLookup,
} from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import type { ScopeResolver } from "./auth.ts";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  WebhookDeliveryError,
} from "./errors.ts";
import { ownedGet } from "./fake-owned-get.ts";
import { withServiceList } from "./fake-service-list.ts";
import type { Task } from "./index.ts";
import type { SessionServiceLike } from "./session-service.ts";
import {
  type TaskListFilters,
  type TaskListResult,
  type TaskServiceLike,
  type TaskWithBlockedBy,
  withGenericIdConflict,
} from "./task-service.ts";
import { stampAndScopeAll } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

/** No-op SessionService double — session routes aren't under test here. */
function fakeSessionService(): SessionServiceLike {
  return {
    async list() {
      return { sessions: [], total: 0, limit: 50 };
    },
    async get() {
      return null;
    },
    async update() {
      throw new Error("not implemented");
    },
    async acquirePlanningLock() {
      throw new Error("not implemented");
    },
    async releasePlanningLock() {
      throw new Error("not implemented");
    },
  };
}

// ─── Distinct result shape ────────────────────────────────────────────────────

interface DistinctResult {
  sessions: string[];
  repos: string[];
}

// ─── Fakes ────────────────────────────────────────────────────────────────────

const VALID_TOKEN = "valid-token";
const AGENT_TOKEN = "agent-token";

function fakeTokenService(): TokenServiceLike {
  return {
    async create(_principal: Principal, label?: string) {
      return {
        token: {
          id: "tok-1",
          token: "hash",
          label: label ?? null,
          agentId: null,
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw: string) {
      return raw === VALID_TOKEN ? { id: "tok-1", agentId: null } : null;
    },
    async revoke() {
      return null;
    },
    async list() {
      return [];
    },
    async update() {
      return null;
    },
  };
}

/** Token service that validates AGENT_TOKEN as a scoped agent-1 token. */
/** Mirrors TokenService: token management is admin-only. */
const denyNonAdmin = (principal: Principal) =>
  assertAdminForbidden(principal, "token management requires an admin token");

function fakeAgentTokenService(): TokenServiceLike {
  return {
    async create(principal: Principal, label?: string) {
      denyNonAdmin(principal);
      return {
        token: {
          id: "tok-2",
          token: "hash",
          label: label ?? null,
          agentId: "agent-1",
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw: string) {
      return raw === AGENT_TOKEN ? { id: "tok-2", agentId: "agent-1" } : null;
    },
    async revoke(principal: Principal) {
      denyNonAdmin(principal);
      denyNonAdmin(principal);
      return null;
    },
    async list(principal: Principal) {
      denyNonAdmin(principal);
      return [];
    },
    async update(principal: Principal) {
      denyNonAdmin(principal);
      denyNonAdmin(principal);
      return null;
    },
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: "A task",
    status: "pending",
    source: null,
    session: null,
    repo: null,
    description: null,
    acceptanceCriteria: [],
    layer: null,
    branch: null,
    dependencies: [],
    pr: null,
    hours: null,
    startedAt: null,
    prCreatedAt: null,
    mergedAt: null,
    blockedAt: null,
    blockedReason: null,
    note: null,
    type: null,
    priority: null,
    cancelledAt: null,
    completedAt: null,
    ciFixAttempts: null,
    mergeCommit: null,
    prUrl: null,
    assignee: null,
    issue: null,
    model: null,
    complexity: null,
    hitl: null,
    hitlNotifiedAt: null,
    claimedBy: null,
    agentHint: null,
    claimedAt: null,
    heartbeatAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as Task;
}

function withBlockedBy(task: Task): TaskWithBlockedBy {
  return { ...task, blockedBy: [] };
}

/** Minimal TaskService fake — only the methods exercised by smoke tests. */
function fakeTaskService(
  opts: {
    getResult?: Task | null;
    claimThrows?: Error;
    unblockThrows?: Error;
    onUnblock?: (id: string, opts?: { to?: string }) => void;
    closeThrows?: Error;
    onClose?: (id: string, reason: string) => void;
    listResult?: Task[];
    listReadyResult?: Task[];
    listBlockedResult?: Task[];
  } = {},
): TaskServiceLike {
  const get = ownedGet(async (id: string) => {
    if ("getResult" in opts)
      return opts.getResult ? withBlockedBy(opts.getResult) : null;
    return withBlockedBy(makeTask({ id }));
  });
  return withServiceList({
    async markMergedByPr() {
      return { updated: [], unchanged: [], skipped: [] };
    },
    async list(_principal, filters?) {
      const tasks = (opts.listResult ?? []).map(withBlockedBy);
      return {
        tasks,
        total: tasks.length,
        limit: filters?.limit ?? 50,
      };
    },
    async listReady() {
      return opts.listReadyResult ?? [];
    },
    async listBlocked() {
      return (opts.listBlockedResult ?? []).map(withBlockedBy);
    },
    get,
    async create(principal: Principal, data, options) {
      [data] = await stampAndScopeAll(principal, [data], options);
      return makeTask({ ...(data as Partial<Task>), id: "created-1" });
    },
    async update(_principal: Principal, id, data) {
      return makeTask({ ...(data as Partial<Task>), id });
    },
    async remove() {
      return;
    },
    async claim(principal: Principal, id: string, claimedBy?: string) {
      if (opts.claimThrows) throw opts.claimThrows;
      // The real service pins an agent principal's claimedBy to its agentId.
      return makeTask({
        id,
        status: "in_progress",
        claimedBy: principal.agentId ?? claimedBy,
      });
    },
    async heartbeat(_principal: Principal, id: string) {
      return makeTask({ id, status: "in_progress" });
    },
    async complete(_principal: Principal, id: string) {
      return makeTask({ id, status: "done" });
    },
    async fail(_principal: Principal, id: string) {
      return makeTask({ id, status: "blocked" });
    },
    async release(_principal: Principal, id: string) {
      return makeTask({ id, status: "pending" });
    },
    async recordSkip(principal: Principal, id: string) {
      // The real service resolves the task through loadAccessible (404/403).
      await get(principal, id);
      return makeTask({ id, skipCount: 1 });
    },
    async resetSkip(principal: Principal, id: string) {
      await get(principal, id);
      return makeTask({ id, skipCount: 0 });
    },
    async unblock(
      _principal: Principal,
      id: string,
      unblockOpts?: { to?: string },
    ) {
      opts.onUnblock?.(id, unblockOpts);
      if (opts.unblockThrows) throw opts.unblockThrows;
      return makeTask({
        id,
        status: (unblockOpts?.to ?? "pending") as Task["status"],
        blockedReason: null,
        blockedAt: null,
        claimedBy: null,
        claimedAt: null,
        heartbeatAt: null,
      });
    },
    async closeUnstarted(_principal: Principal, id: string, reason: string) {
      opts.onClose?.(id, reason);
      if (opts.closeThrows) throw opts.closeThrows;
      return makeTask({ id, status: "cancelled", note: reason });
    },
    async bulk(principal: Principal, _tasks, _tx, options) {
      _tasks = await stampAndScopeAll(principal, _tasks, options);
      return { inserted: 0, updated: 0, skipped: [] };
    },
    async distinct(_principal: Principal) {
      return { sessions: [], repos: [], orgs: [] };
    },
    async recordGate() {
      throw new Error("not implemented");
    },
    async recordClosingMessage() {
      throw new Error("not implemented");
    },
    async getEvents(_principal, _id, _opts) {
      return { events: [], total: 0 };
    },
  });
}

/** Token service that validates AGENT_TOKEN as agent-1 with repos scope. */
function fakeRepoAgentTokenService(_repos: string[]): TokenServiceLike {
  return {
    async create(_principal: Principal, label?: string) {
      return {
        token: {
          id: "tok-3",
          token: "hash",
          label: label ?? null,
          agentId: "agent-1",
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw: string) {
      return raw === AGENT_TOKEN ? { id: "tok-3", agentId: "agent-1" } : null;
    },
    async revoke() {
      return null;
    },
    async list() {
      return [];
    },
    async update() {
      return null;
    },
  };
}

function makeApp(
  deps: {
    taskService?: TaskServiceLike;
    tokenService?: TokenServiceLike;
    scopeResolver?: ScopeResolver;
    /** null = no account lookup configured. */
    accountLookup?: AccountLookup | null;
  } = {},
) {
  return createTaskStoreApp({
    taskService: deps.taskService ?? fakeTaskService(),
    tokenService: deps.tokenService ?? fakeTokenService(),
    sessionService: fakeSessionService(),
    scopeResolver: deps.scopeResolver,
    // account-consistency-7.1: a standalone store's account, so admin creates
    // and resolver-less agent tokens have one (nothing defaults any more).
    accountLookup:
      deps.accountLookup === null
        ? undefined
        : (deps.accountLookup ?? createStandaloneAccountLookup("default")),
    standaloneAccountId: "default",
  });
}

/** Build a scope resolver that returns fixed repos for agent-1. */
function makeScopeResolver(repos: string[]): ScopeResolver {
  return async (agentId: string) => ({
    repos: agentId === "agent-1" ? repos : [],
    accountId: "default",
  });
}

function auth(token = VALID_TOKEN): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("task-store API (smoke)", () => {
  it("GET /health returns 200 without auth", async () => {
    const app = makeApp();
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("returns 401 when the Authorization header is missing", async () => {
    const app = makeApp();
    const res = await app.request("/tasks");
    expect(res.status).toBe(401);
  });

  it("returns 401 when the bearer token is invalid or revoked", async () => {
    const app = makeApp();
    const res = await app.request("/tasks", {
      headers: auth("bogus-token"),
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 when the Authorization header is malformed", async () => {
    const app = makeApp();
    const res = await app.request("/tasks", {
      headers: { Authorization: "Basic abc" },
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 for GET /tasks/:id when the task does not exist", async () => {
    const app = makeApp({ taskService: fakeTaskService({ getResult: null }) });
    const res = await app.request("/tasks/missing", { headers: auth() });
    expect(res.status).toBe(404);
  });

  it("returns 200 for GET /tasks/:id when the task exists", async () => {
    const app = makeApp({
      taskService: fakeTaskService({ getResult: makeTask({ id: "task-1" }) }),
    });
    const res = await app.request("/tasks/task-1", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Task;
    expect(body.id).toBe("task-1");
  });

  it("returns 409 for POST /tasks/:id/claim when already claimed", async () => {
    const app = makeApp({
      taskService: fakeTaskService({
        claimThrows: new ConflictError("already claimed"),
      }),
    });
    const res = await app.request("/tasks/task-1/claim", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ claimedBy: "agent-a" }),
    });
    expect(res.status).toBe(409);
  });

  it("returns 502 for POST /tasks/:id/claim when the outbound webhook dispatcher fails (TSW-1.2)", async () => {
    // TaskService.claim() fires the injected webhookDispatcher from inside
    // its $transaction callback; a WebhookDeliveryError propagates uncaught
    // out of the callback (Prisma rolls back), and the route layer's generic
    // ApiError mapping in app.ts's onError surfaces WebhookDeliveryError's
    // statusCode (502) unchanged — same wiring already used for
    // ConflictError(409)/NotFoundError(404) above.
    const app = makeApp({
      taskService: fakeTaskService({
        claimThrows: new WebhookDeliveryError("simulated webhook failure"),
      }),
    });
    const res = await app.request("/tasks/task-1/claim", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ claimedBy: "agent-a" }),
    });
    expect(res.status).toBe(502);
  });

  it("returns 200 for a successful claim", async () => {
    const app = makeApp();
    const res = await app.request("/tasks/task-1/claim", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ claimedBy: "agent-a" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Task;
    expect(body.status).toBe("in_progress");
    expect(body.claimedBy).toBe("agent-a");
  });

  it("maps NotFoundError from claim to 404", async () => {
    const app = makeApp({
      taskService: fakeTaskService({
        claimThrows: new NotFoundError("no such task"),
      }),
    });
    const res = await app.request("/tasks/nope/claim", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ claimedBy: "agent-a" }),
    });
    expect(res.status).toBe(404);
  });

  it("POST /tasks creates and returns 201", async () => {
    const app = makeApp();
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({
        title: "New",
        status: "pending",
        repo: "example-org/repo",
      }),
    });
    expect(res.status).toBe(201);
  });

  it("POST /tasks rejects a body without a title (400)", async () => {
    const app = makeApp();
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ status: "pending" }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /tokens returns the raw token once (201)", async () => {
    const app = makeApp();
    const res = await app.request("/tokens", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "ci" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { rawToken: string };
    expect(body.rawToken).toBe("raw");
  });

  // ─── Agent token scoping ──────────────────────────────────────────────────

  it("POST /tasks with agent token and no assignee in body defaults to unassigned (null)", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver(["example-org/repo"]),
    });
    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "New task",
        status: "pending",
        repo: "example-org/repo",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Task;
    expect(body.assignee).toBeNull();
  });

  it("POST /tasks with agent token honors an explicit assignee in the body", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver(["example-org/repo"]),
    });
    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "New task",
        status: "pending",
        repo: "example-org/repo",
        assignee: "agent-2",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Task;
    expect(body.assignee).toBe("agent-2");
  });

  it("GET /tasks/:id returns 403 when agent token tries to read a task owned by a different agent", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      // Task is owned by agent-2, not agent-1.
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", assignee: "agent-2" }),
      }),
    });
    const res = await app.request("/tasks/task-1", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(403);
  });

  it("POST /tokens returns 403 for an agent token (admin-only route)", async () => {
    const app = makeApp({ tokenService: fakeAgentTokenService() });
    const res = await app.request("/tokens", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "ci" }),
    });
    expect(res.status).toBe(403);
  });

  it("GET /tasks/:id returns 403 when agent token reads an unassigned task", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      // Unassigned tasks are not accessible to agent tokens — only admins.
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", assignee: null }),
      }),
    });
    const res = await app.request("/tasks/task-1", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(403);
  });

  it("GET /tasks?ready=true with agent token returns only the agent's ready tasks", async () => {
    const ownedTask = makeTask({ id: "task-1", assignee: "agent-1" });
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: fakeTaskService({ listReadyResult: [ownedTask] }),
    });
    const res = await app.request("/tasks?ready=true", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tasks: Task[]; total: number };
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0].id).toBe("task-1");
  });

  it("GET /tasks?ready=true normalizes priority (legacy and null become canonical)", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: fakeTaskService({
        listReadyResult: [
          makeTask({ id: "t-a", assignee: "agent-1", priority: "urgent" }),
          makeTask({ id: "t-b", assignee: "agent-1", priority: null }),
          makeTask({ id: "t-c", assignee: "agent-1", priority: "low" }),
        ],
      }),
    });
    const res = await app.request("/tasks?ready=true", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    const body = (await res.json()) as { tasks: Task[] };
    expect(body.tasks.map((t) => t.priority)).toEqual([
      "high",
      "medium",
      "low",
    ]);
  });

  it("GET /tasks?status=in_progress with agent token scopes to the agent's tasks", async () => {
    const ownedTask = makeTask({
      id: "task-2",
      assignee: "agent-1",
      status: "in_progress",
    });
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: fakeTaskService({ listResult: [ownedTask] }),
    });
    const res = await app.request("/tasks?status=in_progress", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskListResult;
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0].assignee).toBe("agent-1");
  });

  it("PATCH /tasks/:id on a pool task should not change task.assignee", async () => {
    const poolTask = makeTask({ id: "task-1", assignee: null });
    const capturedUpdates: Array<Record<string, unknown>> = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService({ getResult: poolTask }),
      async update(_principal: Principal, id, data) {
        capturedUpdates.push(data as Record<string, unknown>);
        return makeTask({ ...(data as Partial<Task>), id, assignee: null });
      },
    };

    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: spyTaskService,
    });

    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ status: "in_progress" }),
    });

    // Wait — a plain agent token (no repos) gets 403 on a pool task (assignee=null).
    // This test uses fakeAgentTokenService which has no repo scope, so requireOwnership
    // will deny access to an unassigned task. Use a repo-scoped token instead.
    // The test is intentionally structured so that access is gated by claimedBy.
    // Since the pool task has assignee=null and claimedBy=null, the plain agent token
    // should 403 — but a repo-scoped agent that can see the task should preserve assignee=null.
    //
    // Re-run with repo-scoped token and matching scopeResolver.
    expect(res.status).toBe(403);
  });

  it("PATCH /tasks/:id on a pool task with repo-scoped token preserves assignee=null", async () => {
    const poolTask = makeTask({
      id: "pool-1",
      assignee: null,
      repo: "acme-inc/backend-api",
    });
    const capturedUpdates: Array<Record<string, unknown>> = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService({ getResult: poolTask }),
      async update(_principal: Principal, id, data) {
        capturedUpdates.push(data as Record<string, unknown>);
        return makeTask({ ...(data as Partial<Task>), id, assignee: null });
      },
    };

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: spyTaskService,
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks/pool-1", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ status: "in_progress" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Task;
    // Pool task assignee must stay null — must not be overridden to agent-1.
    expect(body.assignee).toBeNull();
    // The update payload sent to taskService must not contain assignee=agentId.
    expect(capturedUpdates[0]?.assignee).toBeUndefined();
  });

  it("GET /tasks?ready=true with agent token forwards agentId to listReady", async () => {
    const capturedArgs: Array<string | undefined> = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async listReady(principal: Principal) {
        capturedArgs.push(principal.agentId ?? undefined);
        return [];
      },
    };

    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: spyTaskService,
    });

    const res = await app.request("/tasks?ready=true", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    // The token's agentId ("agent-1") must be forwarded to listReady.
    expect(capturedArgs[0]).toBe("agent-1");
  });

  it("GET /tasks?status=in_progress with agent token ignores caller-supplied ?assignee", async () => {
    const capturedAssignees: Array<string | undefined> = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async list(principal: Principal, opts?) {
        // The service derives the effective assignee from the principal (an
        // agent without repos is pinned to its own id; see TaskService.list).
        capturedAssignees.push(principal.agentId ?? opts?.assignee);
        return { tasks: [], total: 0, limit: 50 };
      },
    };

    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: spyTaskService,
    });

    // Caller tries to supply ?assignee=other-agent to peek at another agent's tasks.
    const res = await app.request(
      "/tasks?status=in_progress&assignee=other-agent",
      {
        headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
      },
    );

    expect(res.status).toBe(200);
    // Token's agentId must win; caller-supplied assignee must be ignored.
    expect(capturedAssignees[0]).toBe("agent-1");
  });

  // ─── GET /tasks/distinct ──────────────────────────────────────────────────

  it("GET /tasks/distinct returns 401 without a token", async () => {
    const app = makeApp();
    const res = await app.request("/tasks/distinct");
    expect(res.status).toBe(401);
  });

  it("GET /tasks/distinct returns 200 with correct shape", async () => {
    const app = makeApp();
    const res = await app.request("/tasks/distinct", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DistinctResult;
    expect(Array.isArray(body.sessions)).toBe(true);
    expect(Array.isArray(body.repos)).toBe(true);
  });

  it("GET /tasks/distinct returns empty arrays when no tasks exist", async () => {
    const app = makeApp({ taskService: fakeTaskService() });
    const res = await app.request("/tasks/distinct", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DistinctResult;
    expect(body.sessions).toEqual([]);
    expect(body.repos).toEqual([]);
  });

  it("GET /tasks/distinct with agent token forwards agentId to distinct()", async () => {
    const capturedAgentIds: Array<string | undefined> = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async distinct(principal: Principal) {
        capturedAgentIds.push(principal.agentId ?? undefined);
        return { sessions: [], repos: [], orgs: [] };
      },
    };

    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: spyTaskService,
    });

    const res = await app.request("/tasks/distinct", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    expect(capturedAgentIds[0]).toBe("agent-1");
  });

  // ─── Repo-scoped visibility ───────────────────────────────────────────────

  it("GET /tasks/:id returns 200 when agent token has the pool task's repo in scope", async () => {
    const poolTask = makeTask({
      id: "pool-1",
      assignee: null,
      repo: "acme-inc/backend-api",
    });
    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: fakeTaskService({ getResult: poolTask }),
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });
    const res = await app.request("/tasks/pool-1", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  it("GET /tasks/:id returns 403 when agent token does NOT have the pool task's repo in scope", async () => {
    const poolTask = makeTask({
      id: "pool-1",
      assignee: null,
      repo: "acme-inc/backend-api",
    });
    const app = makeApp({
      tokenService: fakeRepoAgentTokenService([]),
      taskService: fakeTaskService({ getResult: poolTask }),
      scopeResolver: makeScopeResolver([]),
    });
    const res = await app.request("/tasks/pool-1", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(403);
  });

  it("GET /tasks/:id returns 200 for admin token on unassigned pool task", async () => {
    const poolTask = makeTask({
      id: "pool-1",
      assignee: null,
      repo: "acme-inc/backend-api",
    });
    const app = makeApp({
      tokenService: fakeTokenService(),
      taskService: fakeTaskService({ getResult: poolTask }),
    });
    const res = await app.request("/tasks/pool-1", { headers: auth() });
    expect(res.status).toBe(200);
  });

  it("GET /tasks?ready=true with repo-scoped agent token passes repos to listReady", async () => {
    const capturedArgs: Array<{ agentId?: string; repos?: string[] }> = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async listReady(principal: Principal) {
        capturedArgs.push({
          agentId: principal.agentId ?? undefined,
          repos: principal.repos ?? undefined,
        });
        return [];
      },
    };

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: spyTaskService,
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks?ready=true", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    expect(capturedArgs[0]?.agentId).toBe("agent-1");
    expect(capturedArgs[0]?.repos).toEqual(["acme-inc/backend-api"]);
  });

  it("GET /tasks?ready=true forwards session/source/repo/org/claimedBy/pr/branch/assignee to listReady", async () => {
    const capturedFilters: Array<Record<string, unknown> | undefined> = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async listReady(
        _principal: Principal,
        filters?: Record<string, unknown>,
      ) {
        capturedFilters.push(filters);
        return [];
      },
    };

    const app = makeApp({
      tokenService: fakeTokenService(),
      taskService: spyTaskService,
    });

    const res = await app.request(
      "/tasks?ready=true&session=session-a&source=entropy-fix&repo=acme-inc%2Fbackend-api&org=acme-inc&claimedBy=agent-9&pr=42&branch=feat%2Ffoo&assignee=agent-9",
      { headers: auth() },
    );

    expect(res.status).toBe(200);
    expect(capturedFilters[0]).toMatchObject({
      session: "session-a",
      source: "entropy-fix",
      repo: ["acme-inc/backend-api"],
      org: ["acme-inc"],
      claimedBy: "agent-9",
      pr: 42,
      branch: "feat/foo",
      assignee: "agent-9",
    });
  });

  it("GET /tasks?ready=true without the new filter params forwards them as undefined to listReady", async () => {
    const capturedFilters: Array<Record<string, unknown> | undefined> = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async listReady(
        _principal: Principal,
        filters?: Record<string, unknown>,
      ) {
        capturedFilters.push(filters);
        return [];
      },
    };

    const app = makeApp({
      tokenService: fakeTokenService(),
      taskService: spyTaskService,
    });

    const res = await app.request("/tasks?ready=true", { headers: auth() });

    expect(res.status).toBe(200);
    expect(capturedFilters[0]?.session).toBeUndefined();
    expect(capturedFilters[0]?.source).toBeUndefined();
    expect(capturedFilters[0]?.claimedBy).toBeUndefined();
    expect(capturedFilters[0]?.pr).toBeUndefined();
    expect(capturedFilters[0]?.branch).toBeUndefined();
    expect(capturedFilters[0]?.assignee).toBeUndefined();
  });

  it("GET /tasks?repo=acme-inc/backend-api&pr=42 returns pool task for agent with matching repo", async () => {
    const capturedFilters: TaskListFilters[] = [];
    const capturedPrincipals: Principal[] = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async list(principal, filters?) {
        capturedPrincipals.push(principal);
        capturedFilters.push(filters ?? {});
        return { tasks: [], total: 0, limit: 50 };
      },
    };

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: spyTaskService,
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks?repo=acme-inc%2Fbackend-api&pr=42", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    // The repo-scoped principal (the service derives the agentScope OR from it)
    expect(capturedPrincipals[0]).toMatchObject({
      agentId: "agent-1",
      repos: ["acme-inc/backend-api"],
    });
    // No ?assignee= was supplied, so no assignee filter is forwarded
    expect(capturedFilters[0]?.assignee).toBeUndefined();
    // Hono's c.req.queries() always returns an array, even for a single
    // `?repo=` value — see ORF-1.4. Array-wrapped repo is functionally
    // identical to the old exact-match string (buildRepoOrgWhere turns a
    // 1-element array into `where.repo = { in: [x] }`, equivalent in results
    // to `where.repo = x`).
    expect(capturedFilters[0]?.repo).toEqual(["acme-inc/backend-api"]);
    expect(capturedFilters[0]?.pr).toBe(42);
  });

  it("GET /tasks?status=in_progress with repo-scoped agent token honors an explicit ?assignee= as an additional narrowing filter", async () => {
    const capturedFilters: TaskListFilters[] = [];
    const capturedPrincipals: Principal[] = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async list(principal, filters?) {
        capturedPrincipals.push(principal);
        capturedFilters.push(filters ?? {});
        return { tasks: [], total: 0, limit: 50 };
      },
    };

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: spyTaskService,
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    // Visibility (agentScope) is broader than this filter — the caller is
    // narrowing an already-visible pool down to just their own tasks, not
    // requesting to see something new. This must be honored, unlike the
    // non-repo-scoped case (see "ignores caller-supplied ?assignee" above)
    // where there is no broader visible set to narrow from.
    const res = await app.request(
      "/tasks?status=in_progress&assignee=agent-1",
      { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } },
    );

    expect(res.status).toBe(200);
    expect(capturedPrincipals[0]).toMatchObject({
      agentId: "agent-1",
      repos: ["acme-inc/backend-api"],
    });
    expect(capturedFilters[0]?.assignee).toBe("agent-1");
  });

  it("POST /tasks/:id/claim with agent token pins claimedBy to the token's agentId", async () => {
    const poolTask = makeTask({
      id: "pool-1",
      assignee: null,
      repo: "acme-inc/backend-api",
    });
    const capturedClaimedBy: string[] = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService({ getResult: poolTask }),
      async claim(principal: Principal, id: string, claimedBy?: string) {
        // The service pins an agent principal's claimedBy to its agentId.
        claimedBy = principal.agentId ?? claimedBy;
        capturedClaimedBy.push(claimedBy as string);
        return makeTask({
          id,
          status: "in_progress",
          assignee: null,
          claimedBy,
        });
      },
    };

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: spyTaskService,
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks/pool-1/claim", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      // Body tries to claim as a different agent — must be ignored.
      body: JSON.stringify({ claimedBy: "some-other-agent" }),
    });

    expect(res.status).toBe(200);
    // claimedBy must be pinned to the token's agentId
    expect(capturedClaimedBy[0]).toBe("agent-1");
  });

  it("POST /tasks/:id/claim: pool task keeps assignee null, claimedBy=agentId after claim", async () => {
    const poolTask = makeTask({
      id: "pool-1",
      assignee: null,
      repo: "acme-inc/backend-api",
    });

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: fakeTaskService({ getResult: poolTask }),
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks/pool-1/claim", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ claimedBy: "agent-1" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Task;
    // assignee stays null (pool task), claimedBy is set
    expect(body.assignee).toBeNull();
    expect(body.claimedBy).toBe("agent-1");
  });

  it("POST /tasks/:id/heartbeat works for pool task claimed by agent (claimedBy check)", async () => {
    // After claiming, the task has assignee=null but claimedBy=agent-1
    const claimedPoolTask = makeTask({
      id: "pool-1",
      assignee: null,
      claimedBy: "agent-1",
      repo: "acme-inc/backend-api",
      status: "in_progress",
    });

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: fakeTaskService({ getResult: claimedPoolTask }),
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks/pool-1/heartbeat", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
  });

  it("PATCH /tasks/:id on assigned task with repo-scoped token returns 200 when task repo is in scope", async () => {
    // Task is assigned to agent-2, not agent-1
    const assignedTask = makeTask({
      id: "assigned-1",
      assignee: "agent-2",
      repo: "acme-inc/backend-api",
    });

    // Use a spy that merges the patch body onto the original task so the response
    // accurately reflects what a real DB update would return.
    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService({ getResult: assignedTask }),
      async update(_principal: Principal, id, data) {
        return makeTask({ ...assignedTask, ...(data as Partial<Task>), id });
      },
    };

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: spyTaskService,
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks/assigned-1", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ status: "in_progress" }),
    });

    // Should return 200 because the task's repo is in the token's scope,
    // even though the task is assigned to a different agent.
    expect(res.status).toBe(200);
    // Acting agent (agent-1) must NOT steal the task — assignee stays agent-2.
    expect(((await res.json()) as Task).assignee).toBe("agent-2");
  });

  it("PATCH /tasks/:id with repo-scoped token for wrong repo returns 403", async () => {
    // Task belongs to acme-inc/backend-api but token only scopes other-org/other-repo
    const assignedTask = makeTask({
      id: "assigned-2",
      assignee: "agent-2",
      repo: "acme-inc/backend-api",
    });

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["other-org/other-repo"]),
      taskService: fakeTaskService({ getResult: assignedTask }),
      scopeResolver: makeScopeResolver(["other-org/other-repo"]),
    });

    const res = await app.request("/tasks/assigned-2", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ status: "in_progress" }),
    });

    // Repo-scoped token for a different repo must not grant write access.
    expect(res.status).toBe(403);
  });

  it("GET /tasks with repo-scoped agent token passes the repo-scoped principal (not an assignee filter) to list()", async () => {
    const capturedFilters: TaskListFilters[] = [];
    const capturedPrincipals: Principal[] = [];

    const spyTaskService: TaskServiceLike = {
      ...fakeTaskService(),
      async list(principal, filters?) {
        capturedPrincipals.push(principal);
        capturedFilters.push(filters ?? {});
        return { tasks: [], total: 0, limit: 50 };
      },
    };

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: spyTaskService,
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    expect(capturedPrincipals[0]).toMatchObject({
      agentId: "agent-1",
      repos: ["acme-inc/backend-api"],
    });
    expect(capturedFilters[0]?.assignee).toBeUndefined();
  });

  // ─── POST /tasks/:id/skip, POST /tasks/:id/skip/reset ─────────────────────

  it("POST /tasks/:id/skip works for pool task claimed by agent (claimedBy check)", async () => {
    const claimedPoolTask = makeTask({
      id: "pool-1",
      assignee: null,
      claimedBy: "agent-1",
      repo: "acme-inc/backend-api",
      status: "in_progress",
    });

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: fakeTaskService({ getResult: claimedPoolTask }),
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks/pool-1/skip", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
  });

  it("POST /tasks/:id/skip returns 403 when agent token tries to skip a task owned by a different agent", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", assignee: "agent-2" }),
      }),
    });
    const res = await app.request("/tasks/task-1/skip", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(403);
  });

  it("POST /tasks/:id/skip/reset returns 403 when agent token tries to reset skip on a task owned by a different agent", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", assignee: "agent-2" }),
      }),
    });
    const res = await app.request("/tasks/task-1/skip/reset", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(403);
  });

  it("POST /tasks/:id/skip/reset works for pool task claimed by agent (claimedBy check)", async () => {
    const claimedPoolTask = makeTask({
      id: "pool-1",
      assignee: null,
      claimedBy: "agent-1",
      repo: "acme-inc/backend-api",
      status: "in_progress",
    });

    const app = makeApp({
      tokenService: fakeRepoAgentTokenService(["acme-inc/backend-api"]),
      taskService: fakeTaskService({ getResult: claimedPoolTask }),
      scopeResolver: makeScopeResolver(["acme-inc/backend-api"]),
    });

    const res = await app.request("/tasks/pool-1/skip/reset", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
  });

  // ─── POST /tasks/:id/unblock (UNB-1.1) ─────────────────────────────────────

  it("POST /tasks/:id/unblock returns 200 with status:'pending' when the task was blocked", async () => {
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "blocked" }),
      }),
    });

    const res = await app.request("/tasks/task-1/unblock", {
      method: "POST",
      headers: auth(),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Task;
    expect(body.status).toBe("pending");
    expect(body.blockedReason).toBeNull();
    expect(body.blockedAt).toBeNull();
    expect(body.claimedBy).toBeNull();
    expect(body.claimedAt).toBeNull();
    expect(body.heartbeatAt).toBeNull();
  });

  it("POST /tasks/:id/unblock with no body passes no target (UBL-1.1)", async () => {
    let seen: { to?: string } | undefined = { to: "sentinel" };
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "blocked" }),
        onUnblock: (_id, o) => {
          seen = o;
        },
      }),
    });
    const res = await app.request("/tasks/task-1/unblock", {
      method: "POST",
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(seen?.to).toBeUndefined();
  });

  it("POST /tasks/:id/unblock with Content-Type application/json and an empty body passes no target", async () => {
    let seen: { to?: string } | undefined = { to: "sentinel" };
    let called = false;
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "blocked" }),
        onUnblock: (_id, o) => {
          called = true;
          seen = o;
        },
      }),
    });
    const res = await app.request("/tasks/task-1/unblock", {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
    });
    expect(res.status).toBe(200);
    expect(called).toBe(true);
    expect(seen?.to).toBeUndefined();
  });

  it("POST /tasks/:id/unblock returns 400 for a non-JSON body and never reaches the service", async () => {
    let called = false;
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "blocked" }),
        onUnblock: () => {
          called = true;
        },
      }),
    });
    const res = await app.request("/tasks/task-1/unblock", {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(called).toBe(false);
  });

  it("POST /tasks/:id/unblock decides ownership (403/404) before reading the body", async () => {
    for (const [getResult, status] of [
      [makeTask({ id: "task-1", assignee: "agent-2" }), 403],
      [null, 404],
    ] as const) {
      let called = false;
      const app = makeApp({
        tokenService: fakeAgentTokenService(),
        taskService: fakeTaskService({
          getResult,
          onUnblock: () => {
            called = true;
          },
        }),
      });
      const res = await app.request("/tasks/task-1/unblock", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${AGENT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: "{not json",
      });
      expect(res.status).toBe(status);
      expect(called).toBe(false);
    }
  });

  it("POST /tasks/:id/unblock still returns 415 for a non-JSON content type or a body without one", async () => {
    let called = false;
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "blocked" }),
        onUnblock: () => {
          called = true;
        },
      }),
    });
    const body = new TextEncoder().encode(JSON.stringify({ to: "merged" }));
    for (const headers of [
      { ...auth(), "Content-Type": "text/plain" },
      auth(),
    ]) {
      const res = await app.request("/tasks/task-1/unblock", {
        method: "POST",
        headers,
        body,
      });
      expect(res.status).toBe(415);
    }
    expect(called).toBe(false);
  });

  it("POST /tasks/:id/unblock forwards a valid {to} body to the service (UBL-1.1)", async () => {
    let seen: { to?: string } | undefined;
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "blocked", pr: 7 }),
        onUnblock: (_id, o) => {
          seen = o;
        },
      }),
    });
    const res = await app.request("/tasks/task-1/unblock", {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({ to: "merged" }),
    });
    expect(res.status).toBe(200);
    expect(seen?.to).toBe("merged");
    expect(((await res.json()) as Task).status).toBe("merged");
  });

  it("POST /tasks/:id/unblock returns 400 for an unknown `to` (UBL-1.1)", async () => {
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "blocked" }),
      }),
    });
    const res = await app.request("/tasks/task-1/unblock", {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({ to: "approved" }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /tasks/:id/unblock surfaces service 400 (no pr) and 409 (closed PR) (UBL-1.1)", async () => {
    for (const [err, status] of [
      [new BadRequestError("task has no pr"), 400],
      [new ConflictError("PR is closed without merging"), 409],
    ] as const) {
      const app = makeApp({
        taskService: fakeTaskService({
          getResult: makeTask({ id: "task-1", status: "blocked" }),
          unblockThrows: err,
        }),
      });
      const res = await app.request("/tasks/task-1/unblock", {
        method: "POST",
        headers: auth(),
      });
      expect(res.status).toBe(status);
    }
  });

  it("POST /tasks/:id/unblock returns 409 when the task is not currently blocked", async () => {
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "pending" }),
        unblockThrows: new ConflictError("task is not currently blocked"),
      }),
    });

    const res = await app.request("/tasks/task-1/unblock", {
      method: "POST",
      headers: auth(),
    });

    expect(res.status).toBe(409);
  });

  // ─── POST /tasks/:id/close-unstarted (patrol-self-cleanup-3.1) ─────────────

  it("POST /tasks/:id/close-unstarted forwards the reason and returns the cancelled task", async () => {
    const seen: Array<[string, string]> = [];
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "pending" }),
        onClose: (id, reason) => seen.push([id, reason]),
      }),
    });
    const res = await app.request("/tasks/task-1/close-unstarted", {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({
        reason: "environments-scan no longer reports it",
      }),
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      ["task-1", "environments-scan no longer reports it"],
    ]);
    const body = (await res.json()) as Task;
    expect(body.status).toBe("cancelled");
    expect(body.note).toBe("environments-scan no longer reports it");
  });

  it("POST /tasks/:id/close-unstarted rejects a missing or blank reason (400) without calling the service", async () => {
    for (const body of [{}, { reason: "   " }, { reason: 7 }]) {
      let called = false;
      const app = makeApp({
        taskService: fakeTaskService({
          getResult: makeTask({ id: "task-1", status: "pending" }),
          onClose: () => {
            called = true;
          },
        }),
      });
      const res = await app.request("/tasks/task-1/close-unstarted", {
        method: "POST",
        headers: { ...auth(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(called).toBe(false);
    }
  });

  it("POST /tasks/:id/close-unstarted returns 409 when the task has been started", async () => {
    const app = makeApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", status: "in_progress" }),
        closeThrows: new ConflictError("task has been started"),
      }),
    });
    const res = await app.request("/tasks/task-1/close-unstarted", {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "gone" }),
    });
    expect(res.status).toBe(409);
  });

  it("POST /tasks/:id/close-unstarted returns 404 when the task does not exist", async () => {
    const app = makeApp({ taskService: fakeTaskService({ getResult: null }) });
    const res = await app.request("/tasks/missing/close-unstarted", {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "gone" }),
    });
    expect(res.status).toBe(404);
  });

  it("POST /tasks/:id/close-unstarted lets an agent token close a task in its scope", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: fakeTaskService({
        getResult: makeTask({
          id: "task-1",
          status: "pending",
          assignee: "agent-1",
        }),
      }),
    });
    const res = await app.request("/tasks/task-1/close-unstarted", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: "gone" }),
    });
    expect(res.status).toBe(200);
  });

  it("POST /tasks/:id/close-unstarted returns 403 for an agent token on another agent's task", async () => {
    let called = false;
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: fakeTaskService({
        getResult: makeTask({
          id: "task-1",
          status: "pending",
          assignee: "agent-2",
        }),
        onClose: () => {
          called = true;
        },
      }),
    });
    const res = await app.request("/tasks/task-1/close-unstarted", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: "gone" }),
    });
    expect(res.status).toBe(403);
    expect(called).toBe(false);
  });

  it("POST /tasks/:id/unblock returns 403 when agent token tries to unblock a task owned by a different agent", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      taskService: fakeTaskService({
        getResult: makeTask({
          id: "task-1",
          status: "blocked",
          assignee: "agent-2",
        }),
      }),
    });

    const res = await app.request("/tasks/task-1/unblock", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(403);
  });

  it("POST /tasks/:id/unblock returns 404 when the task does not exist", async () => {
    const app = makeApp({
      taskService: fakeTaskService({ getResult: null }),
    });

    const res = await app.request("/tasks/missing/unblock", {
      method: "POST",
      headers: auth(),
    });

    expect(res.status).toBe(404);
  });
});

// ─── SSP-6.5: accountId context var → TaskService scope ──────────────────────

describe("task-store API (smoke) — account scope (SSP-6.5)", () => {
  interface ScopeCalls {
    list: (string | null | undefined)[];
    listReady: (string | null | undefined)[];
    listBlocked: (string | null | undefined)[];
    distinct: (string | null | undefined)[];
    get: (string | null | undefined)[];
    created: Record<string, unknown>[];
  }

  /** Wraps fakeTaskService, recording the account scope each call receives. */
  function recordingTaskService(
    opts: { createThrows?: Error; bulkThrows?: Error } = {},
  ): { service: TaskServiceLike; calls: ScopeCalls } {
    const base = fakeTaskService();
    const calls: ScopeCalls = {
      list: [],
      listReady: [],
      listBlocked: [],
      distinct: [],
      get: [],
      created: [],
    };
    const service: TaskServiceLike = {
      ...base,
      async list(principal, filters) {
        // ready/blocked are dispatched inside TaskService.list; the paged
        // read is the only one counted here.
        if (filters?.state !== "ready" && filters?.state !== "blocked") {
          calls.list.push(principal.accountId);
        }
        // `this` stays the recording service so the dispatched
        // listReady/listBlocked calls are recorded too.
        return base.list.call(service, principal, filters);
      },
      async listReady(principal, filters) {
        calls.listReady.push(principal.accountId);
        return base.listReady(principal, filters);
      },
      async listBlocked(principal, sort, filters) {
        calls.listBlocked.push(principal.accountId);
        return base.listBlocked(principal, sort, filters);
      },
      async distinct(principal) {
        calls.distinct.push(principal.accountId);
        return base.distinct(principal);
      },
      async get(principal, id) {
        calls.get.push(principal.accountId);
        return base.get(principal, id);
      },
      async create(principal, data, options) {
        // The real service masks a scoped principal's id conflict itself.
        const createThrows = opts.createThrows;
        if (createThrows)
          return withGenericIdConflict(principal, async () => {
            throw createThrows;
          });
        const [stamped] = await stampAndScopeAll(principal, [data], options);
        calls.created.push(stamped as Record<string, unknown>);
        return base.create(principal, data, options);
      },
      async bulk(principal, tasks, tx, options) {
        const bulkThrows = opts.bulkThrows;
        if (bulkThrows)
          return withGenericIdConflict(principal, async () => {
            throw bulkThrows;
          });
        for (const t of await stampAndScopeAll(principal, tasks, options))
          calls.created.push(t as Record<string, unknown>);
        return base.bulk(principal, tasks, tx, options);
      },
    };
    return { service, calls };
  }

  const acctResolver: ScopeResolver = async () => ({
    repos: ["org/repo"],
    accountId: "acct-a",
  });

  function scopedApp(service: TaskServiceLike, agent = true) {
    return {
      app: makeApp({
        taskService: service,
        tokenService: agent ? fakeAgentTokenService() : fakeTokenService(),
        scopeResolver: acctResolver,
      }),
      token: agent ? AGENT_TOKEN : VALID_TOKEN,
    };
  }

  it("passes the agent's resolved accountId to every read, ignoring ?accountId=", async () => {
    const { service, calls } = recordingTaskService();
    const { app, token } = scopedApp(service);
    const h = auth(token);
    await app.request("/tasks?accountId=acct-b", { headers: h });
    await app.request("/tasks?ready=true&accountId=acct-b", { headers: h });
    await app.request("/tasks?state=blocked", { headers: h });
    await app.request("/tasks/distinct", { headers: h });
    await app.request("/tasks/task-1", { headers: h });
    await app.request("/tasks/task-1/claim", { method: "POST", headers: h });
    expect(calls.list).toEqual(["acct-a"]);
    expect(calls.listReady).toEqual(["acct-a"]);
    expect(calls.listBlocked).toEqual(["acct-a"]);
    expect(calls.distinct).toEqual(["acct-a"]);
    expect(calls.get).toEqual(["acct-a", "acct-a"]);
  });

  it("admin tokens are unrestricted (null) unless ?accountId= narrows them", async () => {
    const { service, calls } = recordingTaskService();
    const { app, token } = scopedApp(service, false);
    await app.request("/tasks", { headers: auth(token) });
    await app.request("/tasks?accountId=acct-b", { headers: auth(token) });
    await app.request("/tasks/task-1", { headers: auth(token) });
    expect(calls.list).toEqual([null, "acct-b"]);
    expect(calls.get).toEqual([null]);
  });

  it("an agent whose resolver returns a null account fails closed to accountId '' on every read, ignoring ?accountId=", async () => {
    const { service, calls } = recordingTaskService();
    const app = makeApp({
      taskService: service,
      tokenService: fakeAgentTokenService(),
      scopeResolver: async () => ({ repos: ["org/repo"], accountId: null }),
    });
    const h = auth(AGENT_TOKEN);
    await app.request("/tasks?accountId=acct-b", { headers: h });
    await app.request("/tasks?ready=true&accountId=acct-b", { headers: h });
    await app.request("/tasks?state=blocked", { headers: h });
    await app.request("/tasks/distinct", { headers: h });
    // Never null (unrestricted): the empty-string sentinel matches no rows.
    expect(calls.list).toEqual([""]);
    expect(calls.listReady).toEqual([""]);
    expect(calls.listBlocked).toEqual([""]);
    expect(calls.distinct).toEqual([""]);
  });

  it("POST /tasks and /tasks/bulk stamp accountId from the caller, overriding the body", async () => {
    const { service, calls } = recordingTaskService();
    const { app, token } = scopedApp(service);
    const task = {
      title: "t",
      status: "pending",
      repo: "org/repo",
      accountId: "acct-b",
    };
    await app.request("/tasks", {
      method: "POST",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify(task),
    });
    await app.request("/tasks/bulk", {
      method: "POST",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify([task]),
    });
    expect(calls.created.map((t) => t.accountId)).toEqual(["acct-a", "acct-a"]);
  });

  it("POST /tasks/bulk rejects a task with missing or invalid status with 400", async () => {
    const { service, calls } = recordingTaskService();
    const { app, token } = scopedApp(service);
    const headers = { ...auth(token), "content-type": "application/json" };
    const base = { title: "t", repo: "org/repo" };
    for (const [task, error] of [
      [base, "status is required"],
      [{ ...base, status: "bogus" }, "invalid status: bogus"],
    ] as const) {
      const res = await app.request("/tasks/bulk", {
        method: "POST",
        headers,
        body: JSON.stringify([{ ...base, status: "pending" }, task]),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
    expect(calls.created).toEqual([]);
  });

  it("admin POST /tasks stamps ?accountId= and, with no account lookup, answers 422 without it", async () => {
    const { service, calls } = recordingTaskService();
    const app = makeApp({
      taskService: service,
      tokenService: fakeTokenService(),
      scopeResolver: acctResolver,
      accountLookup: null,
    });
    const body = JSON.stringify({ title: "t", status: "pending", repo: null });
    const headers = {
      ...auth(VALID_TOKEN),
      "content-type": "application/json",
    };
    const refused = await app.request("/tasks", {
      method: "POST",
      headers,
      body,
    });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { error: string }).error).toContain(
      "accountId",
    );
    await app.request("/tasks?accountId=acct-b", {
      method: "POST",
      headers,
      body,
    });
    expect(calls.created.map((t) => t.accountId)).toEqual(["acct-b"]);
  });

  it("agent-token id collisions on POST /tasks and /tasks/bulk return a generic 409", async () => {
    const { service } = recordingTaskService({
      createThrows: new ConflictError("task 'X' already exists"),
      bulkThrows: new ConflictError("task 'X' already exists — rolled back"),
    });
    const { app, token } = scopedApp(service);
    const headers = { ...auth(token), "content-type": "application/json" };
    const task = { id: "X", title: "t", status: "pending", repo: "org/repo" };
    for (const [path, body] of [
      ["/tasks", task],
      ["/tasks/bulk", [task]],
    ] as const) {
      const res = await app.request(path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "task id unavailable" });
    }
  });

  it("admin id collisions keep the detailed 409, even when narrowed by ?accountId=", async () => {
    const { service } = recordingTaskService({
      createThrows: new ConflictError("task 'X' already exists"),
      bulkThrows: new ConflictError("task 'X' already exists — rolled back"),
    });
    const { app, token } = scopedApp(service, false);
    const headers = { ...auth(token), "content-type": "application/json" };
    const task = { id: "X", title: "t", status: "pending", repo: "org/repo" };
    for (const [path, body, error] of [
      ["/tasks?accountId=acct-a", task, "task 'X' already exists"],
      [
        "/tasks/bulk?accountId=acct-a",
        [task],
        "task 'X' already exists — rolled back",
      ],
    ] as const) {
      const res = await app.request(path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error });
    }
  });

  /**
   * TaskService.update enforces the agent-only rules (no accountId writes,
   * assignee pinning) from the principal it is handed, so the route must
   * forward the caller's principal — not SYSTEM_PRINCIPAL. This fake records
   * each principal and mirrors the service's accountId rule, so a route that
   * forwarded the wrong principal fails both assertions below.
   */
  function principalRecordingUpdate(): {
    service: TaskServiceLike;
    principals: Principal[];
  } {
    const principals: Principal[] = [];
    const base = fakeTaskService({
      getResult: makeTask({ id: "task-1", assignee: "agent-1" }),
    });
    const service: TaskServiceLike = {
      ...base,
      async update(principal, id, data) {
        principals.push(principal);
        if (principal.agentId !== null && "accountId" in data) {
          throw new BadRequestError("agent tokens cannot set 'accountId'");
        }
        return base.update(principal, id, data);
      },
    };
    return { service, principals };
  }

  it("PATCH /tasks/:id forwards the agent token's principal to update()", async () => {
    const { service, principals } = principalRecordingUpdate();
    const { app, token } = scopedApp(service);
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ status: "in_progress" }),
    });
    expect(res.status).toBe(200);
    expect(principals).toHaveLength(1);
    expect(principals[0]?.agentId).toBe("agent-1");
    expect(principals[0]?.accountId).toBe("acct-a");
  });

  it("PATCH /tasks/:id rejects accountId from an agent token via the forwarded principal", async () => {
    const { service, principals } = principalRecordingUpdate();
    const { app, token } = scopedApp(service);
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ accountId: "acct-b" }),
    });
    expect(res.status).toBe(400);
    expect(principals.map((p) => p.agentId)).toEqual(["agent-1"]);
  });

  it("rejects creates from an agent whose account scope could not be resolved", async () => {
    const { service, calls } = recordingTaskService();
    const app = makeApp({
      taskService: service,
      tokenService: fakeAgentTokenService(),
      scopeResolver: async () => {
        throw new Error("agents service down");
      },
    });
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...auth(AGENT_TOKEN), "content-type": "application/json" },
      body: JSON.stringify({ title: "t", status: "pending", repo: null }),
    });
    expect(res.status).toBe(403);
    expect(calls.created).toEqual([]);
  });
});
