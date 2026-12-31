import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { ownedGet } from "./fake-owned-get.ts";
import { withServiceList } from "./fake-service-list.ts";
import type { Task } from "./index.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type {
  TaskListFilters,
  TaskListResult,
  TaskServiceLike,
  TaskWithBlockedBy,
} from "./task-service.ts";
import { scopeAll, scopeOne } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

// ─── Fakes ────────────────────────────────────────────────────────────────────

const VALID_TOKEN = "valid-token";
const AGENT_TOKEN = "agent-token";
const AGENT_ID = "agent-1";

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
      if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: AGENT_ID };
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

function withBlockedBy(
  task: Task,
  blockedBy: TaskWithBlockedBy["blockedBy"] = [],
): TaskWithBlockedBy {
  return { ...task, blockedBy };
}

function fakeTaskService(opts: {
  listResult?: Task[];
  listNextCursor?: string | null;
  listReadyResult?: Task[];
  listBlockedResult?: Task[];
  capturedListFilters?: TaskListFilters[];
  capturedListPrincipals?: Principal[];
  capturedListReadyArgs?: Array<string | undefined>;
  capturedListReadyFilters?: Array<Record<string, unknown> | undefined>;
  capturedListBlockedCalls?: number[];
  capturedListBlockedArgs?: Array<string | undefined>;
  capturedListBlockedSortArgs?: Array<"asc" | "desc" | undefined>;
  capturedListBlockedFilters?: Array<Record<string, unknown> | undefined>;
}): TaskServiceLike {
  return withServiceList({
    async closeUnstarted() {
      throw new Error("not implemented");
    },
    async markMergedByPr() {
      return { updated: [], unchanged: [], skipped: [] };
    },
    async list(principal: Principal, filters?: TaskListFilters) {
      opts.capturedListPrincipals?.push(principal);
      if (opts.capturedListFilters && filters) {
        opts.capturedListFilters.push({ ...filters });
      }
      const tasks = (opts.listResult ?? []).map((t) => withBlockedBy(t));
      return {
        tasks,
        total: tasks.length,
        limit: filters?.limit ?? 50,
        nextCursor: opts.listNextCursor,
      };
    },
    async listReady(principal: Principal, filters?: Record<string, unknown>) {
      const agentId = principal.agentId ?? undefined;
      if (opts.capturedListReadyArgs) opts.capturedListReadyArgs.push(agentId);
      if (opts.capturedListReadyFilters)
        opts.capturedListReadyFilters.push(filters);
      return opts.listReadyResult ?? [];
    },
    async listBlocked(
      principal: Principal,
      sort?: "asc" | "desc",
      filters?: Record<string, unknown>,
    ) {
      const agentId = principal.agentId ?? undefined;
      if (opts.capturedListBlockedCalls) opts.capturedListBlockedCalls.push(1);
      if (opts.capturedListBlockedArgs)
        opts.capturedListBlockedArgs.push(agentId);
      if (opts.capturedListBlockedSortArgs)
        opts.capturedListBlockedSortArgs.push(sort);
      if (opts.capturedListBlockedFilters)
        opts.capturedListBlockedFilters.push(filters);
      return (opts.listBlockedResult ?? []).map((t) => withBlockedBy(t));
    },
    get: ownedGet(async (id: string) => {
      return withBlockedBy(makeTask({ id }));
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
  });
}

function auth(): Record<string, string> {
  return { Authorization: `Bearer ${VALID_TOKEN}` };
}

function agentAuth(): Record<string, string> {
  return { Authorization: `Bearer ${AGENT_TOKEN}` };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("GET /tasks keyset cursor (smoke)", () => {
  it("returns nextCursor from list() on the paginated list", async () => {
    const app = makeApp(
      fakeTaskService({
        listResult: [makeTask({ id: "t1" })],
        listNextCursor: "abc_-123",
      }),
    );
    const res = await app.request("/tasks?limit=1", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskListResult;
    expect(body.nextCursor).toBe("abc_-123");
    expect(typeof body.total).toBe("number");
    expect(body.limit).toBe(1);
    expect(body).not.toHaveProperty("offset");
  });

  it("returns nextCursor: null on the last page", async () => {
    const app = makeApp(
      fakeTaskService({ listResult: [makeTask()], listNextCursor: null }),
    );
    const res = await app.request("/tasks", { headers: auth() });
    expect(((await res.json()) as TaskListResult).nextCursor).toBeNull();
  });

  it("coerces a missing nextCursor to null (never omitted)", async () => {
    const app = makeApp(fakeTaskService({ listResult: [makeTask()] }));
    const res = await app.request("/tasks", { headers: auth() });
    const body = (await res.json()) as Record<string, unknown>;
    expect("nextCursor" in body).toBe(true);
    expect(body.nextCursor).toBeNull();
  });

  it("forwards ?cursor to list()", async () => {
    const capturedListFilters: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters }));
    await app.request("/tasks?cursor=opaque", { headers: auth() });
    expect(capturedListFilters[0]?.cursor).toBe("opaque");
  });

  it("?ready=true returns nextCursor: null", async () => {
    const app = makeApp(
      fakeTaskService({ listReadyResult: [makeTask({ id: "r1" })] }),
    );
    const res = await app.request("/tasks?ready=true", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskListResult;
    expect(body.nextCursor).toBeNull();
    expect(body.total).toBe(1);
  });

  it("?state=ready returns nextCursor: null", async () => {
    const app = makeApp(fakeTaskService({}));
    const res = await app.request("/tasks?state=ready", { headers: auth() });
    expect(((await res.json()) as TaskListResult).nextCursor).toBeNull();
  });

  it("?state=blocked returns nextCursor: null", async () => {
    const app = makeApp(
      fakeTaskService({ listBlockedResult: [makeTask({ id: "b1" })] }),
    );
    const res = await app.request("/tasks?state=blocked", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskListResult;
    expect(body.nextCursor).toBeNull();
    expect(body.total).toBe(1);
  });

  it("agent tokens get nextCursor too", async () => {
    const app = makeApp(
      fakeTaskService({ listResult: [makeTask()], listNextCursor: "c" }),
    );
    const res = await app.request("/tasks", { headers: agentAuth() });
    expect(((await res.json()) as TaskListResult).nextCursor).toBe("c");
  });
});

describe("GET /tasks multi-agent scope (smoke, MPV-1.1)", () => {
  it("admin token: scopeAgentIds/scopeRepos are parsed into list({ scope }) and combine with cursor", async () => {
    const captured: TaskListFilters[] = [];
    const app = makeApp(
      fakeTaskService({
        listResult: [makeTask({ id: "t1" })],
        listNextCursor: "next-1",
        capturedListFilters: captured,
      }),
    );
    const res = await app.request(
      "/tasks?scopeAgentIds=a,b&scopeRepos=org/r1&limit=1&cursor=abc&repo=org/r1",
      { headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as TaskListResult).nextCursor).toBe("next-1");
    expect(captured[0]?.scope).toEqual({
      agentIds: ["a", "b"],
      repos: ["org/r1"],
    });
    expect(captured[0]?.cursor).toBe("abc");
    expect(captured[0]?.repo).toEqual(["org/r1"]);
  });

  it("admin token: an empty scope is still passed as a (empty) scope, never dropped", async () => {
    const captured: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters: captured }));
    const res = await app.request("/tasks?scopeAgentIds=&scopeRepos=", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(captured[0]?.scope).toEqual({ agentIds: [], repos: [] });
  });

  it("admin ?repos= is passed as repoIn; empty stays [] (ACM-7.6)", async () => {
    const captured: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters: captured }));
    await app.request("/tasks?repos=org/a,org/b", { headers: auth() });
    await app.request("/tasks?repos=", { headers: auth() });
    await app.request("/tasks", { headers: auth() });
    expect(captured[0]?.repoIn).toEqual(["org/a", "org/b"]);
    expect(captured[1]?.repoIn).toEqual([]);
    expect(captured[2]?.repoIn).toBeUndefined();
  });

  it("agent token: ?repos= is ignored and never widens scope (ACM-7.6)", async () => {
    const captured: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters: captured }));
    const res = await app.request("/tasks?repos=org/other", {
      headers: agentAuth(),
    });
    expect(res.status).toBe(200);
    expect(captured[0]?.repoIn).toBeUndefined();
  });

  it("admin token without the params: no scope is set", async () => {
    const captured: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters: captured }));
    await app.request("/tasks", { headers: auth() });
    expect(captured[0]?.scope).toBeUndefined();
  });

  it("agent token: scope params reach list() with the agent principal (the service rejects them)", async () => {
    // The admin-only rule lives in TaskService.list; the HTTP 400 for an
    // agent token is covered in tasks.blocked-reason-code.integration.test.ts.
    const captured: TaskListFilters[] = [];
    const principals: Principal[] = [];
    const app = makeApp(
      fakeTaskService({
        capturedListFilters: captured,
        capturedListPrincipals: principals,
      }),
    );
    await app.request("/tasks?scopeAgentIds=other-agent", {
      headers: agentAuth(),
    });
    expect(captured[0]?.scope).toEqual({
      agentIds: ["other-agent"],
      repos: [],
    });
    expect(principals[0]?.agentId).toBe(AGENT_ID);
  });
});

describe("GET /tasks agentId filter (smoke)", () => {
  it("repeated ?agentId= is parsed into list({ agentIds }) and combines with limit/cursor", async () => {
    const captured: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters: captured }));
    const res = await app.request(
      "/tasks?agentId=a&agentId=b&limit=2&cursor=abc",
      { headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(captured[0]?.agentIds).toEqual(["a", "b"]);
    expect(captured[0]?.cursor).toBe("abc");
  });

  it("a comma-separated value is split; an absent or blank param adds no filter", async () => {
    const captured: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters: captured }));
    await app.request("/tasks?agentId=a,b", { headers: auth() });
    await app.request("/tasks?agentId=", { headers: auth() });
    await app.request("/tasks", { headers: auth() });
    expect(captured[0]?.agentIds).toEqual(["a", "b"]);
    expect(captured[1]?.agentIds).toBeUndefined();
    expect(captured[2]?.agentIds).toBeUndefined();
  });
});

describe("GET /tasks blockedReasonCode + paged ready/blocked (smoke)", () => {
  it("forwards ?blockedReasonCode to list()", async () => {
    const captured: TaskListFilters[] = [];
    const app = makeApp(fakeTaskService({ capturedListFilters: captured }));
    const res = await app.request("/tasks?blockedReasonCode=main_red", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(captured[0]?.blockedReasonCode).toBe("main_red");
  });

  it("forwards ?blockedReasonCode to listBlocked() with state=blocked", async () => {
    const filters: Array<Record<string, unknown> | undefined> = [];
    const app = makeApp(
      fakeTaskService({ capturedListBlockedFilters: filters }),
    );
    const res = await app.request(
      "/tasks?state=blocked&blockedReasonCode=gate",
      { headers: auth() },
    );
    expect(res.status).toBe(200);
    expect(filters[0]?.blockedReasonCode).toBe("gate");
  });

  it("state=blocked stays unpaged without limit/cursor", async () => {
    const app = makeApp(
      fakeTaskService({
        listBlockedResult: [
          makeTask({ id: "b1" }),
          makeTask({ id: "b2" }),
          makeTask({ id: "b3" }),
        ],
      }),
    );
    const res = await app.request("/tasks?state=blocked", { headers: auth() });
    const body = (await res.json()) as TaskListResult;
    expect(body.tasks).toHaveLength(3);
    expect(body.nextCursor).toBeNull();
    expect(body.total).toBe(3);
  });

  it("state=blocked honors an explicit limit and returns a nextCursor", async () => {
    const base = Date.UTC(2026, 0, 1);
    const app = makeApp(
      fakeTaskService({
        listBlockedResult: [1, 2, 3].map((n) =>
          makeTask({ id: `b${n}`, createdAt: new Date(base + n * 1000) }),
        ),
      }),
    );
    const res = await app.request("/tasks?state=blocked&limit=2", {
      headers: auth(),
    });
    const body = (await res.json()) as TaskListResult;
    expect(body.tasks.map((t) => t.id)).toEqual(["b1", "b2"]);
    expect(body.total).toBe(3);
    expect(typeof body.nextCursor).toBe("string");
    const res2 = await app.request(
      `/tasks?state=blocked&limit=2&cursor=${body.nextCursor}`,
      { headers: auth() },
    );
    const body2 = (await res2.json()) as TaskListResult;
    expect(body2.tasks.map((t) => t.id)).toEqual(["b3"]);
    expect(body2.nextCursor).toBeNull();
  });

  it("state=ready honors an explicit limit and returns a nextCursor", async () => {
    const base = Date.UTC(2026, 0, 1);
    const app = makeApp(
      fakeTaskService({
        listReadyResult: [1, 2, 3].map((n) =>
          makeTask({ id: `r${n}`, createdAt: new Date(base + n * 1000) }),
        ),
      }),
    );
    const res = await app.request("/tasks?state=ready&limit=2", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskListResult;
    expect(body.tasks.map((t) => t.id)).toEqual(["r1", "r2"]);
    expect(body.total).toBe(3);
    expect(typeof body.nextCursor).toBe("string");
    const res2 = await app.request(
      `/tasks?state=ready&limit=2&cursor=${body.nextCursor}`,
      { headers: auth() },
    );
    const body2 = (await res2.json()) as TaskListResult;
    expect(body2.tasks.map((t) => t.id)).toEqual(["r3"]);
    expect(body2.total).toBe(3);
    expect(body2.nextCursor).toBeNull();
  });

  it("state=ready stays unpaged without limit/cursor", async () => {
    const app = makeApp(
      fakeTaskService({
        listReadyResult: [
          makeTask({ id: "r1" }),
          makeTask({ id: "r2" }),
          makeTask({ id: "r3" }),
        ],
      }),
    );
    const res = await app.request("/tasks?state=ready", { headers: auth() });
    const body = (await res.json()) as TaskListResult;
    expect(body.tasks).toHaveLength(3);
    expect(body.nextCursor).toBeNull();
    expect(body.total).toBe(3);
  });

  it("forwards ?blockedReasonCode to listReady() with state=ready", async () => {
    const filters: Array<Record<string, unknown> | undefined> = [];
    const app = makeApp(fakeTaskService({ capturedListReadyFilters: filters }));
    const res = await app.request("/tasks?state=ready&blockedReasonCode=gate", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(filters[0]?.blockedReasonCode).toBe("gate");
  });

  it("admin ?repos= is passed to listReady() as repoIn; empty stays []", async () => {
    const filters: Array<Record<string, unknown> | undefined> = [];
    const app = makeApp(fakeTaskService({ capturedListReadyFilters: filters }));
    await app.request("/tasks?state=ready&repos=org/a,org/b", {
      headers: auth(),
    });
    await app.request("/tasks?state=ready&repos=", { headers: auth() });
    await app.request("/tasks?state=ready", { headers: auth() });
    expect(filters[0]?.repoIn).toEqual(["org/a", "org/b"]);
    expect(filters[1]?.repoIn).toEqual([]);
    expect(filters[2]?.repoIn).toBeUndefined();
  });

  it("admin ?repos= is passed to listBlocked() as repoIn; empty stays []", async () => {
    const filters: Array<Record<string, unknown> | undefined> = [];
    const app = makeApp(
      fakeTaskService({ capturedListBlockedFilters: filters }),
    );
    await app.request("/tasks?state=blocked&repos=org/a,org/b", {
      headers: auth(),
    });
    await app.request("/tasks?state=blocked&repos=", { headers: auth() });
    await app.request("/tasks?state=blocked", { headers: auth() });
    expect(filters[0]?.repoIn).toEqual(["org/a", "org/b"]);
    expect(filters[1]?.repoIn).toEqual([]);
    expect(filters[2]?.repoIn).toBeUndefined();
  });

  it("agent token: ?repos= never reaches listReady()/listBlocked() as repoIn", async () => {
    const ready: Array<Record<string, unknown> | undefined> = [];
    const blocked: Array<Record<string, unknown> | undefined> = [];
    const app = makeApp(
      fakeTaskService({
        capturedListReadyFilters: ready,
        capturedListBlockedFilters: blocked,
      }),
    );
    const r1 = await app.request("/tasks?state=ready&repos=org/other", {
      headers: agentAuth(),
    });
    const r2 = await app.request("/tasks?state=blocked&repos=org/other", {
      headers: agentAuth(),
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(ready[0]?.repoIn).toBeUndefined();
    expect(blocked[0]?.repoIn).toBeUndefined();
  });
});
