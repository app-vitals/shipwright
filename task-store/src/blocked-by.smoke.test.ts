/**
 * task-store/src/blocked-by.smoke.test.ts
 *
 * Smoke tests verifying that blockedBy is present on both
 * GET /tasks/:id and GET /tasks (list) responses.
 *
 * No real socket, no real DB — services are injected as in-memory fakes.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { computeBlockedBy } from "./blocked-by.ts";
import { ownedGet } from "./fake-owned-get.ts";
import type { Task } from "./index.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type {
  TaskListFilters,
  TaskServiceLike,
  TaskWithBlockedBy,
} from "./task-service.ts";
import { classifyTaskState } from "./task-state.ts";
import { scopeAll, scopeOne } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

// ─── Fakes ────────────────────────────────────────────────────────────────────

const VALID_TOKEN = "valid-token";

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

/** Attach blockedBy to a Task using the real computeBlockedBy helper. */
function withBlockedBy(task: Task, allTasks: Task[]): TaskWithBlockedBy {
  const blockedBy = computeBlockedBy(task, allTasks);
  return {
    ...task,
    blockedBy,
    state: classifyTaskState({ ...task, blockedBy }),
  };
}

/** Task service fake that returns configured tasks for get/list. */
function fakeTaskService(
  opts: {
    getResult?: Task | null;
    listResult?: Task[];
    listReadyResult?: Task[];
    listBlockedResult?: Task[];
    allTasks?: Task[];
  } = {},
): TaskServiceLike {
  const allTasks = opts.allTasks ?? [];
  return {
    async closeUnstarted() {
      throw new Error("not implemented");
    },
    async markMergedByPr() {
      return { updated: [], unchanged: [], skipped: [] };
    },
    async list(_principal: Principal, filters?: TaskListFilters) {
      const tasks = opts.listResult ?? allTasks;
      const tasksWithBlockedBy = tasks.map((t) => withBlockedBy(t, allTasks));
      return {
        tasks: tasksWithBlockedBy,
        total: tasks.length,
        limit: filters?.limit ?? 50,
      };
    },
    async listReady() {
      return opts.listReadyResult ?? [];
    },
    async listBlocked() {
      return (opts.listBlockedResult ?? []).map((t) =>
        withBlockedBy(t, allTasks),
      );
    },
    get: ownedGet(async (id: string) => {
      if ("getResult" in opts) {
        if (!opts.getResult) return null;
        return withBlockedBy(opts.getResult, allTasks);
      }
      const found = allTasks.find((t) => t.id === id) ?? makeTask({ id });
      return withBlockedBy(found, allTasks);
    }),
    async create(principal: Principal, data) {
      data = scopeOne(principal, data);
      return makeTask({ ...(data as Partial<Task>), id: "created-1" });
    },
    async update(_principal: Principal, id, data) {
      return makeTask({ ...(data as Partial<Task>), id });
    },
    async remove() {
      return;
    },
    async claim(_principal: Principal, id: string, claimedBy?: string) {
      return makeTask({ id, status: "in_progress", claimedBy });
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
    async recordSkip(_principal: Principal, id: string) {
      return makeTask({ id, skipCount: 1 });
    },
    async resetSkip(_principal: Principal, id: string) {
      return makeTask({ id, skipCount: 0 });
    },
    async unblock(_principal: Principal, id: string) {
      return makeTask({ id, status: "pending" });
    },
    async bulk(principal: Principal, _tasks) {
      _tasks = scopeAll(principal, _tasks);
      return { inserted: 0, updated: 0, skipped: [] };
    },
    async distinct(_principal) {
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
  };
}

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

function makeApp(taskService: TaskServiceLike) {
  return createTaskStoreApp({
    taskService,
    tokenService: fakeTokenService(),
    sessionService: fakeSessionService(),
  });
}

function auth(): Record<string, string> {
  return { Authorization: `Bearer ${VALID_TOKEN}` };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("blockedBy field on API responses (smoke)", () => {
  // Fine-grained hitl/dependency permutations are covered by
  // blocked-by.unit.test.ts against computeBlockedBy directly. These smoke
  // tests only confirm the field is wired through each HTTP route.

  it("GET /tasks/:id includes blockedBy on the response", async () => {
    const task = makeTask({
      id: "t1",
      status: "pending",
      hitl: true,
    });
    const app = makeApp(fakeTaskService({ getResult: task }));
    const res = await app.request("/tasks/t1", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskWithBlockedBy;
    expect(Array.isArray(body.blockedBy)).toBe(true);
    expect(body.blockedBy).toContainEqual({ type: "hitl" });
  });

  it("GET /tasks list response includes blockedBy on each task", async () => {
    const task = makeTask({
      id: "t1",
      status: "pending",
      hitl: true,
    });
    const app = makeApp(fakeTaskService({ listResult: [task] }));
    const res = await app.request("/tasks", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tasks: TaskWithBlockedBy[] };
    expect(Array.isArray(body.tasks[0].blockedBy)).toBe(true);
    expect(body.tasks[0].blockedBy).toContainEqual({ type: "hitl" });
  });

  // ─── Derived `state` (service-layer-consolidation 14.2) ────────────────────

  it("GET /tasks/:id includes the derived state next to blockedBy", async () => {
    const task = makeTask({ id: "t1", status: "in_progress", hitl: true });
    const app = makeApp(fakeTaskService({ getResult: task }));
    const res = await app.request("/tasks/t1", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskWithBlockedBy;
    expect(body.state).toBe("blocked");
  });

  it("GET /tasks includes the derived state on each task", async () => {
    const tasks = [
      makeTask({ id: "r", status: "pending" }),
      makeTask({ id: "p", status: "in_progress" }),
      makeTask({ id: "c", status: "done" }),
    ];
    const app = makeApp(
      fakeTaskService({ listResult: tasks, allTasks: tasks }),
    );
    const res = await app.request("/tasks", { headers: auth() });
    const body = (await res.json()) as { tasks: TaskWithBlockedBy[] };
    expect(Object.fromEntries(body.tasks.map((t) => [t.id, t.state]))).toEqual({
      r: "ready",
      p: "in_progress",
      c: "closed",
    });
  });

  it("GET /tasks?fields=state is an accepted projection", async () => {
    const app = makeApp(
      fakeTaskService({ listResult: [makeTask({ id: "t1" })] }),
    );
    const res = await app.request("/tasks?fields=state", { headers: auth() });
    expect(res.status).toBe(200);
  });
});
