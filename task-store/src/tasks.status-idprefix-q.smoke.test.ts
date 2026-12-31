/**
 * task-store/src/tasks.status-idprefix-q.smoke.test.ts
 *
 * Smoke coverage for GET /tasks multi-value ?status=a,b, ?idPrefix= and ?q=
 * (route parsing/validation and the filters forwarded to TaskService.list).
 * DB behavior is covered by tasks.status-idprefix-q.integration.test.ts.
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

describe("GET /tasks multi-status, idPrefix and q (smoke)", () => {
  async function get(qs: string, captured: TaskListFilters[] = []) {
    const app = makeApp(fakeTaskService({ capturedListFilters: captured }));
    return app.request(`/tasks${qs}`, { headers: auth() });
  }

  it("forwards a comma-separated status list as an array", async () => {
    const captured: TaskListFilters[] = [];
    const res = await get("?status=pending,blocked", captured);
    expect(res.status).toBe(200);
    expect(captured[0]?.status).toEqual(["pending", "blocked"]);
  });

  it("trims whitespace and skips empty items", async () => {
    const captured: TaskListFilters[] = [];
    const res = await get("?status=pending,%20blocked%20,,", captured);
    expect(res.status).toBe(200);
    expect(captured[0]?.status).toEqual(["pending", "blocked"]);
  });

  it("keeps a single status as a plain string (unchanged)", async () => {
    const captured: TaskListFilters[] = [];
    const res = await get("?status=pending", captured);
    expect(res.status).toBe(200);
    expect(captured[0]?.status).toBe("pending");
  });

  it("400s with the offending value when any list item is invalid", async () => {
    const res = await get("?status=pending,claimed");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("invalid status: 'claimed'");
  });

  it("400s when the trimmed list is empty", async () => {
    expect((await get("?status=,")).status).toBe(400);
    expect((await get("?status=%20")).status).toBe(400);
  });

  it("forwards idPrefix and q", async () => {
    const captured: TaskListFilters[] = [];
    const res = await get("?idPrefix=ABC-&q=Fix%20Bug", captured);
    expect(res.status).toBe(200);
    expect(captured[0]?.idPrefix).toBe("ABC-");
    expect(captured[0]?.q).toBe("Fix Bug");
  });

  it("leaves idPrefix and q undefined when omitted", async () => {
    const captured: TaskListFilters[] = [];
    await get("", captured);
    expect(captured[0]?.idPrefix).toBeUndefined();
    expect(captured[0]?.q).toBeUndefined();
  });

  it("composes with state (status still forwarded alongside state)", async () => {
    const captured: TaskListFilters[] = [];
    const res = await get("?status=pending,blocked&state=open", captured);
    expect(res.status).toBe(200);
    expect(captured[0]?.status).toEqual(["pending", "blocked"]);
    expect(captured[0]?.state).toBe("open");
  });

  it("forwards idPrefix and q to listReady and listBlocked", async () => {
    const seen: unknown[] = [];
    const svc = fakeTaskService();
    svc.listReady = async (_p, filters) => {
      seen.push(filters);
      return [];
    };
    svc.listBlocked = async (_p, _s, filters) => {
      seen.push(filters);
      return [];
    };
    const app = makeApp(svc);
    await app.request("/tasks?state=ready&idPrefix=X-&q=foo", {
      headers: auth(),
    });
    await app.request("/tasks?state=blocked&idPrefix=X-&q=foo", {
      headers: auth(),
    });
    expect(seen).toHaveLength(2);
    for (const f of seen as { idPrefix?: string; q?: string }[]) {
      expect(f.idPrefix).toBe("X-");
      expect(f.q).toBe("foo");
    }
  });
  it("forwards ?agentId= (repeatable, comma-separated) to listReady and listBlocked", async () => {
    const seen: unknown[] = [];
    const svc = fakeTaskService();
    svc.listReady = async (_p, filters) => {
      seen.push(filters);
      return [];
    };
    svc.listBlocked = async (_p, _s, filters) => {
      seen.push(filters);
      return [];
    };
    const app = makeApp(svc);
    await app.request("/tasks?state=ready&agentId=a1&agentId=a2,a3", {
      headers: auth(),
    });
    await app.request("/tasks?state=blocked&agentId=a1", { headers: auth() });
    expect(seen).toHaveLength(2);
    expect((seen[0] as { agentIds?: string[] }).agentIds).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
    expect((seen[1] as { agentIds?: string[] }).agentIds).toEqual(["a1"]);
  });
  it("forwards ?excludeKind= to list, listReady and listBlocked and rejects unknown kinds", async () => {
    const seen: unknown[] = [];
    const listed: TaskListFilters[] = [];
    const svc = fakeTaskService({ capturedListFilters: listed });
    svc.listReady = async (_p, filters) => {
      seen.push(filters);
      return [];
    };
    svc.listBlocked = async (_p, _s, filters) => {
      seen.push(filters);
      return [];
    };
    const app = makeApp(svc);
    await app.request("/tasks?excludeKind=idea", { headers: auth() });
    await app.request("/tasks?state=ready&excludeKind=idea", {
      headers: auth(),
    });
    await app.request("/tasks?state=blocked&excludeKind=idea", {
      headers: auth(),
    });
    expect(listed[0]?.excludeKind).toBe("idea");
    for (const f of seen as { excludeKind?: string }[]) {
      expect(f.excludeKind).toBe("idea");
    }
    const bad = await app.request("/tasks?excludeKind=nope", {
      headers: auth(),
    });
    expect(bad.status).toBe(400);
  });
});
