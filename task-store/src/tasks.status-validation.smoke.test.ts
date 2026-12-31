/**
 * task-store/src/tasks.status-validation.smoke.test.ts
 *
 * Smoke coverage for GET /tasks?status= input validation (Sentry issue
 * 7603167547). Before this fix, an unvalidated ?status= value (e.g.
 * "claimed" — not a member of the Prisma TaskStatus enum) reached
 * taskService.list() unchecked; against the real Prisma-backed service this
 * throws PrismaClientValidationError, which is not an ApiError and falls
 * into the generic onError 500 branch. The fix validates ?status= against
 * the union of OPEN_STATUSES/CLOSED_STATUSES (task-store/src/statuses.ts)
 * before calling taskService.list(), returning 400 via BadRequestError for
 * anything outside that set — matching the "status is required" validation
 * precedent on POST /tasks.
 *
 * The fake TaskServiceLike below never throws on an invalid status (it has
 * no knowledge of Prisma's enum), so this test suite is only meaningful
 * against the route's own validation, not against fake behavior.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { ownedGet } from "./fake-owned-get.ts";
import { withServiceList } from "./fake-service-list.ts";
import type { Task } from "./index.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskListFilters, TaskServiceLike } from "./task-service.ts";
import { scopeAll, scopeOne } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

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
      if (raw === VALID_TOKEN) return { id: "tok-1", agentId: null };
      return null;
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

function fakeTaskService(
  opts: { listResult?: Task[]; capturedListFilters?: TaskListFilters[] } = {},
): TaskServiceLike {
  return withServiceList({
    async closeUnstarted() {
      throw new Error("not implemented");
    },
    async markMergedByPr() {
      return { updated: [], unchanged: [], skipped: [] };
    },
    async list(_principal: Principal, filters?: TaskListFilters) {
      if (opts.capturedListFilters && filters) {
        opts.capturedListFilters.push({ ...filters });
      }
      const tasks = (opts.listResult ?? []).map((t) => ({
        ...t,
        blockedBy: [],
      }));
      return {
        tasks,
        total: tasks.length,
        limit: filters?.limit ?? 50,
      };
    },
    async listReady() {
      return [];
    },
    async listBlocked() {
      return [];
    },
    get: ownedGet(async (id: string) => {
      return { ...makeTask({ id }), blockedBy: [] };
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
    async distinct() {
      return { sessions: [], repos: [], orgs: [] };
    },
    async recordGate() {
      throw new Error("not implemented");
    },
    async recordClosingMessage() {
      throw new Error("not implemented");
    },
    async getEvents() {
      return { events: [], total: 0 };
    },
  });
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
    // account-consistency-7.1: admin creates need an account.
    accountLookup: createStandaloneAccountLookup("default"),
  });
}

function auth(): Record<string, string> {
  return { Authorization: `Bearer ${VALID_TOKEN}` };
}

describe("GET /tasks status validation (smoke)", () => {
  it("returns 400 (not 500) for a status value that is not in the TaskStatus enum ('claimed')", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks?status=claimed", {
      headers: auth(),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("invalid status");
    expect(body.error).toContain("claimed");
  });

  it("returns 400 for another arbitrary non-enum status value", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks?status=bogus-status", {
      headers: auth(),
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 for an empty ?status= value", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks?status=", { headers: auth() });
    expect(res.status).toBe(400);
  });

  it("returns 400 for a valid status value with unexpected casing ('Pending')", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks?status=Pending", {
      headers: auth(),
    });
    expect(res.status).toBe(400);
  });

  it("still returns 200 for a valid TaskStatus enum value ('pending')", async () => {
    const capturedListFilters: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters }));
    const res = await app.request("/tasks?status=pending", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(capturedListFilters[0]?.status).toBe("pending");
  });

  it("still returns 200 for each valid TaskStatus enum value", async () => {
    const validStatuses = [
      "pending",
      "in_progress",
      "pr_open",
      "approved",
      "merged",
      "done",
      "deployed",
      "released",
      "blocked",
      "cancelled",
    ];
    for (const status of validStatuses) {
      const app = makeApp(fakeTaskService());
      const res = await app.request(`/tasks?status=${status}`, {
        headers: auth(),
      });
      expect(res.status).toBe(200);
    }
  });

  it("still returns 200 when ?status= is omitted entirely (no filter applied)", async () => {
    const capturedListFilters: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters }));
    const res = await app.request("/tasks", { headers: auth() });
    expect(res.status).toBe(200);
    expect(capturedListFilters[0]?.status).toBeUndefined();
  });
});

describe("released status end to end at the route layer (MPD-1.1, smoke)", () => {
  it("GET /tasks?status=released returns 200 and forwards the filter", async () => {
    const capturedListFilters: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters }));
    const res = await app.request("/tasks?status=released", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(capturedListFilters[0]?.status).toBe("released");
  });

  it("POST /tasks accepts status 'released' with releasedAt", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({
        title: "Released task",
        status: "released",
        repo: "org/repo",
        releasedAt: "2026-01-07T00:00:00.000Z",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Task;
    expect(body.status).toBe("released");
    expect(body.releasedAt).toBe("2026-01-07T00:00:00.000Z");
  });

  it("PATCH /tasks/:id accepts {status:'released', releasedAt}", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({
        status: "released",
        releasedAt: "2026-01-07T00:00:00.000Z",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Task;
    expect(body.status).toBe("released");
    expect(body.releasedAt).toBe("2026-01-07T00:00:00.000Z");
  });

  it("POST /tasks/bulk accepts status 'released'", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks/bulk", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify([
        { id: "rel-1", title: "Released", status: "released", repo: null },
      ]),
    });
    expect(res.status).toBe(200);
  });
});

describe("dropped deploying status is rejected (MPD-3.5, smoke)", () => {
  it("GET /tasks?status=deploying returns 400", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks?status=deploying", {
      headers: auth(),
    });
    expect(res.status).toBe(400);
  });

  it("POST /tasks with status 'deploying' returns 400", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({
        title: "Deploying task",
        status: "deploying",
        repo: "org/repo",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH /tasks/:id with status 'deploying' returns 400", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ status: "deploying" }),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH /tasks/:id silently strips the dropped deployingAt field (REMOVED_TASK_FIELDS)", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({
        note: "x",
        deployingAt: "2026-01-07T00:00:00.000Z",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("deployingAt");
  });

  it("POST /tasks/bulk with status 'deploying' returns 400", async () => {
    const app = makeApp(fakeTaskService());
    const res = await app.request("/tasks/bulk", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify([
        { id: "dep-1", title: "Deploying", status: "deploying", repo: null },
      ]),
    });
    expect(res.status).toBe(400);
  });
});
