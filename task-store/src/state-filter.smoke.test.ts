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
  listReadyResult?: Task[];
  listBlockedResult?: Task[];
  capturedListFilters?: TaskListFilters[];
  capturedListReadyArgs?: Array<string | undefined>;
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
    async list(_principal: Principal, filters?: TaskListFilters) {
      if (opts.capturedListFilters && filters) {
        opts.capturedListFilters.push({ ...filters });
      }
      const tasks = (opts.listResult ?? []).map((t) => withBlockedBy(t));
      return {
        tasks,
        total: tasks.length,
        limit: filters?.limit ?? 50,
      };
    },
    async listReady(principal: Principal) {
      const agentId = principal.agentId ?? undefined;
      if (opts.capturedListReadyArgs) opts.capturedListReadyArgs.push(agentId);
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

describe("GET /tasks state filter (smoke)", () => {
  // ─── state=open (unchanged) ──────────────────────────────────────────────────

  it("GET /tasks?state=open returns 200 with list shape", async () => {
    const taskService = fakeTaskService({
      listResult: [makeTask({ id: "t1", status: "pending" })],
    });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=open", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskListResult;
    expect(typeof body.total).toBe("number");
    expect(Array.isArray(body.tasks)).toBe(true);
  });

  it("GET /tasks?state=open passes state=open to list()", async () => {
    const capturedListFilters: TaskListFilters[] = [];
    const taskService = fakeTaskService({ capturedListFilters });
    const app = makeApp(taskService);
    await app.request("/tasks?state=open", { headers: auth() });
    expect(capturedListFilters[0]?.state).toBe("open");
  });

  // ─── state=closed (unchanged) ────────────────────────────────────────────────

  it("GET /tasks?state=closed returns 200 with list shape", async () => {
    const taskService = fakeTaskService({
      listResult: [makeTask({ id: "t1", status: "done" })],
    });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=closed", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskListResult;
    expect(typeof body.total).toBe("number");
    expect(Array.isArray(body.tasks)).toBe(true);
  });

  it("GET /tasks?state=closed passes state=closed to list()", async () => {
    const capturedListFilters: TaskListFilters[] = [];
    const taskService = fakeTaskService({ capturedListFilters });
    const app = makeApp(taskService);
    await app.request("/tasks?state=closed", { headers: auth() });
    expect(capturedListFilters[0]?.state).toBe("closed");
  });

  // ─── state=ready ─────────────────────────────────────────────────────────────

  it("GET /tasks?state=ready returns 200", async () => {
    const readyTask = makeTask({ id: "t1", status: "pending" });
    const taskService = fakeTaskService({ listReadyResult: [readyTask] });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=ready", { headers: auth() });
    expect(res.status).toBe(200);
  });

  it("GET /tasks?state=ready returns paginated list shape", async () => {
    const readyTask = makeTask({ id: "t1", status: "pending" });
    const taskService = fakeTaskService({ listReadyResult: [readyTask] });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=ready", { headers: auth() });
    const body = (await res.json()) as { tasks: Task[]; total: number };
    expect(Array.isArray(body.tasks)).toBe(true);
    expect(typeof body.total).toBe("number");
    expect(body.tasks[0].id).toBe("t1");
  });

  it("GET /tasks?state=ready delegates to listReady()", async () => {
    const capturedListReadyArgs: Array<string | undefined> = [];
    const taskService = fakeTaskService({ capturedListReadyArgs });
    const app = makeApp(taskService);
    await app.request("/tasks?state=ready", { headers: auth() });
    expect(capturedListReadyArgs).toHaveLength(1);
  });

  it("GET /tasks?state=ready returns tasks from listReady()", async () => {
    const readyTask1 = makeTask({ id: "t1", status: "pending" });
    const readyTask2 = makeTask({ id: "t2", status: "pending" });
    const taskService = fakeTaskService({
      listReadyResult: [readyTask1, readyTask2],
    });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=ready", { headers: auth() });
    const body = (await res.json()) as { tasks: Task[]; total: number };
    expect(body.tasks).toHaveLength(2);
    expect(body.tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(body.total).toBe(2);
  });

  it("GET /tasks?state=ready returns empty tasks when no ready tasks", async () => {
    const taskService = fakeTaskService({ listReadyResult: [] });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=ready", { headers: auth() });
    const body = (await res.json()) as { tasks: Task[]; total: number };
    expect(Array.isArray(body.tasks)).toBe(true);
    expect(body.tasks).toHaveLength(0);
    expect(body.total).toBe(0);
  });

  it("GET /tasks?state=ready forwards session/source/repo/org/claimedBy/pr/branch/assignee to listReady", async () => {
    const capturedFilters: Array<Record<string, unknown> | undefined> = [];
    const baseFake = fakeTaskService({});
    const taskService: TaskServiceLike = {
      ...baseFake,
      async listReady(
        _principal: Principal,
        filters?: Record<string, unknown>,
      ) {
        capturedFilters.push(filters);
        return [];
      },
    };
    const app = makeApp(taskService);

    const res = await app.request(
      "/tasks?state=ready&session=session-a&source=entropy-fix&repo=acme-inc%2Fbackend-api&org=acme-inc&claimedBy=agent-9&pr=42&branch=feat%2Ffoo&assignee=agent-9",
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

  // ─── hitl filter for state=ready (HTF-1.1) ─────────────────────────────────

  it("GET /tasks?state=ready&hitl=true forwards hitl: true to listReady", async () => {
    const capturedFilters: Array<Record<string, unknown> | undefined> = [];
    const baseFake = fakeTaskService({});
    const taskService: TaskServiceLike = {
      ...baseFake,
      async listReady(
        _principal: Principal,
        filters?: Record<string, unknown>,
      ) {
        capturedFilters.push(filters);
        return [];
      },
    };
    const app = makeApp(taskService);

    const res = await app.request("/tasks?state=ready&hitl=true", {
      headers: auth(),
    });

    expect(res.status).toBe(200);
    expect(capturedFilters[0]).toMatchObject({ hitl: true });
  });

  it("GET /tasks?state=ready&hitl=false forwards hitl: false to listReady", async () => {
    const capturedFilters: Array<Record<string, unknown> | undefined> = [];
    const baseFake = fakeTaskService({});
    const taskService: TaskServiceLike = {
      ...baseFake,
      async listReady(
        _principal: Principal,
        filters?: Record<string, unknown>,
      ) {
        capturedFilters.push(filters);
        return [];
      },
    };
    const app = makeApp(taskService);

    const res = await app.request("/tasks?state=ready&hitl=false", {
      headers: auth(),
    });

    expect(res.status).toBe(200);
    expect(capturedFilters[0]).toMatchObject({ hitl: false });
  });

  it("GET /tasks?state=ready without ?hitl forwards hitl: undefined to listReady", async () => {
    const capturedFilters: Array<Record<string, unknown> | undefined> = [];
    const baseFake = fakeTaskService({});
    const taskService: TaskServiceLike = {
      ...baseFake,
      async listReady(
        _principal: Principal,
        filters?: Record<string, unknown>,
      ) {
        capturedFilters.push(filters);
        return [];
      },
    };
    const app = makeApp(taskService);

    const res = await app.request("/tasks?state=ready", { headers: auth() });

    expect(res.status).toBe(200);
    expect(capturedFilters[0]).toMatchObject({ hitl: undefined });
  });

  // ─── state=in_progress ───────────────────────────────────────────────────────

  it("GET /tasks?state=in_progress returns 200", async () => {
    const taskService = fakeTaskService({
      listResult: [makeTask({ id: "t1", status: "in_progress" })],
    });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=in_progress", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
  });

  it("GET /tasks?state=in_progress returns paginated list shape", async () => {
    const taskService = fakeTaskService({
      listResult: [makeTask({ id: "t1", status: "in_progress" })],
    });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=in_progress", {
      headers: auth(),
    });
    const body = (await res.json()) as TaskListResult;
    expect(typeof body.total).toBe("number");
    expect(typeof body.limit).toBe("number");
    expect(body).not.toHaveProperty("offset");
    expect(Array.isArray(body.tasks)).toBe(true);
  });

  it("GET /tasks?state=in_progress passes state=in_progress to list()", async () => {
    const capturedListFilters: TaskListFilters[] = [];
    const taskService = fakeTaskService({ capturedListFilters });
    const app = makeApp(taskService);
    await app.request("/tasks?state=in_progress", { headers: auth() });
    expect(capturedListFilters[0]?.state).toBe("in_progress");
  });

  it("GET /tasks?state=in_progress returns tasks from the list service", async () => {
    const t1 = makeTask({ id: "t1", status: "in_progress" });
    const t2 = makeTask({ id: "t2", status: "pr_open" });
    const taskService = fakeTaskService({ listResult: [t1, t2] });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=in_progress", {
      headers: auth(),
    });
    const body = (await res.json()) as TaskListResult;
    expect(body.tasks).toHaveLength(2);
    expect(body.tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  // ─── state=blocked ───────────────────────────────────────────────────────────

  it("GET /tasks?state=blocked returns 200", async () => {
    const taskService = fakeTaskService({
      listBlockedResult: [makeTask({ id: "t1", status: "blocked" })],
    });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=blocked", { headers: auth() });
    expect(res.status).toBe(200);
  });

  it("GET /tasks?state=blocked returns paginated list shape", async () => {
    const blockedTask = makeTask({ id: "t1", status: "blocked" });
    const taskService = fakeTaskService({ listBlockedResult: [blockedTask] });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=blocked", { headers: auth() });
    const body = (await res.json()) as {
      tasks: TaskWithBlockedBy[];
      total: number;
    };
    expect(Array.isArray(body.tasks)).toBe(true);
    expect(typeof body.total).toBe("number");
  });

  it("GET /tasks?state=blocked delegates to listBlocked()", async () => {
    const capturedListBlockedCalls: number[] = [];
    const taskService = fakeTaskService({ capturedListBlockedCalls });
    const app = makeApp(taskService);
    await app.request("/tasks?state=blocked", { headers: auth() });
    expect(capturedListBlockedCalls).toHaveLength(1);
  });

  it("GET /tasks?state=blocked returns tasks from listBlocked()", async () => {
    const b1 = makeTask({ id: "t1", status: "blocked" });
    const b2 = makeTask({ id: "t2", status: "pending" });
    const taskService = fakeTaskService({ listBlockedResult: [b1, b2] });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=blocked", { headers: auth() });
    const body = (await res.json()) as {
      tasks: TaskWithBlockedBy[];
      total: number;
    };
    expect(body.tasks).toHaveLength(2);
    expect(body.tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(body.total).toBe(2);
  });

  it("GET /tasks?state=blocked returns empty tasks when no blocked tasks", async () => {
    const taskService = fakeTaskService({ listBlockedResult: [] });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=blocked", { headers: auth() });
    const body = (await res.json()) as {
      tasks: TaskWithBlockedBy[];
      total: number;
    };
    expect(Array.isArray(body.tasks)).toBe(true);
    expect(body.tasks).toHaveLength(0);
    expect(body.total).toBe(0);
  });

  it("GET /tasks?state=blocked response includes blockedBy on each task", async () => {
    const blockedTask = makeTask({ id: "t1", status: "blocked" });
    const taskService = fakeTaskService({ listBlockedResult: [blockedTask] });
    const app = makeApp(taskService);
    const res = await app.request("/tasks?state=blocked", { headers: auth() });
    const body = (await res.json()) as {
      tasks: TaskWithBlockedBy[];
      total: number;
    };
    expect(Array.isArray(body.tasks[0].blockedBy)).toBe(true);
  });

  // ─── agent token scoping for state=blocked ────────────────────────────────

  it("GET /tasks?state=blocked passes agentId to listBlocked() for agent tokens", async () => {
    const capturedListBlockedArgs: Array<string | undefined> = [];
    const taskService = fakeTaskService({ capturedListBlockedArgs });
    const app = makeApp(taskService);
    await app.request("/tasks?state=blocked", { headers: agentAuth() });
    expect(capturedListBlockedArgs).toHaveLength(1);
    expect(capturedListBlockedArgs[0]).toBe(AGENT_ID);
  });

  it("GET /tasks?state=blocked passes undefined agentId to listBlocked() for admin tokens", async () => {
    const capturedListBlockedArgs: Array<string | undefined> = [];
    const taskService = fakeTaskService({ capturedListBlockedArgs });
    const app = makeApp(taskService);
    await app.request("/tasks?state=blocked", { headers: auth() });
    expect(capturedListBlockedArgs).toHaveLength(1);
    expect(capturedListBlockedArgs[0]).toBeUndefined();
  });

  // ─── sort param for state=blocked ──────────────────────────────────────────

  it("GET /tasks?state=blocked&sort=desc forwards sort='desc' to listBlocked()", async () => {
    const capturedListBlockedSortArgs: Array<"asc" | "desc" | undefined> = [];
    const taskService = fakeTaskService({ capturedListBlockedSortArgs });
    const app = makeApp(taskService);
    await app.request("/tasks?state=blocked&sort=desc", { headers: auth() });
    expect(capturedListBlockedSortArgs).toHaveLength(1);
    expect(capturedListBlockedSortArgs[0]).toBe("desc");
  });

  it("GET /tasks?state=blocked without ?sort forwards undefined to listBlocked() (default asc)", async () => {
    const capturedListBlockedSortArgs: Array<"asc" | "desc" | undefined> = [];
    const taskService = fakeTaskService({ capturedListBlockedSortArgs });
    const app = makeApp(taskService);
    await app.request("/tasks?state=blocked", { headers: auth() });
    expect(capturedListBlockedSortArgs).toHaveLength(1);
    expect(capturedListBlockedSortArgs[0]).toBeUndefined();
  });

  it("GET /tasks?state=blocked&sort=desc returns tasks newest-first", async () => {
    // fakeTaskService's listBlocked() doesn't itself sort — apply the
    // route's sort filter here to model what the real Prisma-backed
    // service does, so this test exercises the query-param → service →
    // response round trip (mirrors the GET /prs?sort=desc round-trip test
    // in prs.smoke.test.ts).
    const oldest = makeTask({
      id: "t-oldest",
      status: "blocked",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const middle = makeTask({
      id: "t-middle",
      status: "blocked",
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    });
    const newest = makeTask({
      id: "t-newest",
      status: "blocked",
      createdAt: new Date("2026-01-03T00:00:00.000Z"),
    });
    const baseFake = fakeTaskService({
      listBlockedResult: [oldest, middle, newest],
    });
    const taskServiceWithSort: TaskServiceLike = {
      ...baseFake,
      async listBlocked(principal: Principal, sort?: "asc" | "desc") {
        const tasks = await baseFake.listBlocked(principal, sort);
        const sorted = [...tasks].sort((a, b) => {
          const diff = a.createdAt.getTime() - b.createdAt.getTime();
          return sort === "desc" ? -diff : diff;
        });
        return sorted;
      },
    };
    const app = makeApp(taskServiceWithSort);

    const res = await app.request("/tasks?state=blocked&sort=desc", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tasks: TaskWithBlockedBy[];
      total: number;
    };
    expect(body.tasks.map((t) => t.id)).toEqual([
      "t-newest",
      "t-middle",
      "t-oldest",
    ]);
  });

  // ─── new filters for state=blocked (ATB-1.2) ───────────────────────────────

  it("GET /tasks?state=blocked forwards session/source/repo/org/claimedBy/pr/branch/assignee to listBlocked", async () => {
    const capturedListBlockedFilters: Array<
      Record<string, unknown> | undefined
    > = [];
    const taskService = fakeTaskService({ capturedListBlockedFilters });
    const app = makeApp(taskService);

    const res = await app.request(
      "/tasks?state=blocked&session=session-a&source=entropy-fix&repo=acme-inc%2Fbackend-api&org=acme-inc&claimedBy=agent-9&pr=42&branch=feat%2Ffoo&assignee=agent-9",
      { headers: auth() },
    );

    expect(res.status).toBe(200);
    expect(capturedListBlockedFilters[0]).toMatchObject({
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

  it("GET /tasks?state=blocked without the new filter params forwards them as undefined to listBlocked", async () => {
    const capturedListBlockedFilters: Array<
      Record<string, unknown> | undefined
    > = [];
    const taskService = fakeTaskService({ capturedListBlockedFilters });
    const app = makeApp(taskService);

    await app.request("/tasks?state=blocked", { headers: auth() });

    expect(capturedListBlockedFilters[0]).toMatchObject({
      session: undefined,
      source: undefined,
      claimedBy: undefined,
      pr: undefined,
      branch: undefined,
      assignee: undefined,
    });
  });

  // ─── hitl filter for state=blocked (HTF-1.1) ───────────────────────────────

  it("GET /tasks?state=blocked&hitl=true forwards hitl: true to listBlocked", async () => {
    const capturedListBlockedFilters: Array<
      Record<string, unknown> | undefined
    > = [];
    const taskService = fakeTaskService({ capturedListBlockedFilters });
    const app = makeApp(taskService);

    const res = await app.request("/tasks?state=blocked&hitl=true", {
      headers: auth(),
    });

    expect(res.status).toBe(200);
    expect(capturedListBlockedFilters[0]).toMatchObject({ hitl: true });
  });

  it("GET /tasks?state=blocked&hitl=false forwards hitl: false to listBlocked", async () => {
    const capturedListBlockedFilters: Array<
      Record<string, unknown> | undefined
    > = [];
    const taskService = fakeTaskService({ capturedListBlockedFilters });
    const app = makeApp(taskService);

    const res = await app.request("/tasks?state=blocked&hitl=false", {
      headers: auth(),
    });

    expect(res.status).toBe(200);
    expect(capturedListBlockedFilters[0]).toMatchObject({ hitl: false });
  });

  it("GET /tasks?state=blocked without ?hitl forwards hitl: undefined to listBlocked", async () => {
    const capturedListBlockedFilters: Array<
      Record<string, unknown> | undefined
    > = [];
    const taskService = fakeTaskService({ capturedListBlockedFilters });
    const app = makeApp(taskService);

    const res = await app.request("/tasks?state=blocked", { headers: auth() });

    expect(res.status).toBe(200);
    expect(capturedListBlockedFilters[0]).toMatchObject({ hitl: undefined });
  });
});
