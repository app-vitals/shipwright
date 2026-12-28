/**
 * task-store/src/routes/tasks.openapi.smoke.test.ts
 *
 * TDD smoke test for TSM-1.2: verify that createTasksRoutes returns an
 * OpenAPIHono app and that all endpoints continue to work after the migration.
 *
 * Tests written BEFORE the implementation to drive the conversion.
 */

import { describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  assertCanAccessTask,
  assertCanUpdateTaskFields,
  type Principal,
} from "../access-policy.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { ApiError, BadRequestError, NotFoundError } from "../errors.ts";
import { ownedGet } from "../fake-owned-get.ts";
import { withServiceList } from "../fake-service-list.ts";
import { buildTaskStoreSpec } from "../generate-spec.ts";
import type { Task, TaskEvent } from "../index.ts";
import { type SpecParam, sampleValue } from "../lib/spec-param-sample.ts";
import type { TaskServiceLike } from "../task-service.ts";
import { scopeAll, scopeOne } from "../test-principal.ts";
import { createTasksRoutes } from "./tasks.ts";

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
    deployedAt: null,
    ciFixAttempts: null,
    mergeCommit: null,
    prUrl: null,
    assignee: null,
    issue: null,
    model: null,
    complexity: null,
    hitl: null,
    claimedBy: null,
    agentHint: null,
    claimedAt: null,
    heartbeatAt: null,
    simplifyTotal: null,
    simplifyDry: null,
    simplifyDeadCode: null,
    simplifyNaming: null,
    simplifyComplexity: null,
    simplifyConsistency: null,
    coverageDelta: null,
    effortLevel: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    costUsd: null,
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as Task;
}

function withBlockedBy(task: Task) {
  return { ...task, blockedBy: [] };
}

function makeEvent(overrides: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id: "event-1",
    taskId: "task-1",
    field: "status",
    oldValue: "pending",
    newValue: "in_progress",
    actor: "agent-abc123",
    method: "claim",
    at: "2026-08-17T00:00:00.000Z",
    createdAt: new Date(),
    ...overrides,
  } as TaskEvent;
}

function fakeTaskService(
  opts: {
    tasks?: Task[];
    onList?: (filters: unknown) => void;
    ownerLookup?: "ok" | "unavailable";
    onListReady?: (filters: unknown) => void;
    onListBlocked?: (filters: unknown) => void;
    onBulk?: (tasks: unknown) => void;
    onUpdate?: (id: string, data: unknown) => void;
    onCreate?: (data: unknown) => void;
    eventsResult?: { events: TaskEvent[]; total: number } | Error;
    getEventsCalls?: Array<{
      id: string;
      opts?: { limit?: number };
    }>;
  } = {},
): TaskServiceLike {
  const tasks = opts.tasks ?? [];
  return withServiceList({
    async closeUnstarted() {
      throw new Error("not implemented");
    },
    async markMergedByPr() {
      return { updated: [], unchanged: [], skipped: [] };
    },
    async list(_principal, filters) {
      opts.onList?.(filters);
      return {
        tasks: tasks.map(withBlockedBy),
        total: tasks.length,
        limit: 50,
        ...(opts.ownerLookup ? { ownerLookup: opts.ownerLookup } : {}),
      };
    },
    ...(opts.ownerLookup
      ? {
          async resolveOwner() {
            return {
              filters: {
                ownerId: opts.ownerLookup === "ok" ? "mem_a" : "no-match",
              },
              ownerLookup: opts.ownerLookup,
            };
          },
        }
      : {}),
    async listReady(_principal, filters) {
      opts.onListReady?.(filters);
      return tasks;
    },
    async listBlocked(_principal, _sort, filters) {
      opts.onListBlocked?.(filters);
      return tasks.map(withBlockedBy);
    },
    get: ownedGet(async (id: string) => {
      const t = tasks.find((t) => t.id === id);
      return t ? withBlockedBy(t) : null;
    }),
    async create(principal: Principal, data) {
      data = scopeOne(principal, data);
      opts.onCreate?.(data);
      return makeTask({ ...(data as Partial<Task>), id: "created-1" });
    },
    async update(principal: Principal, id, data) {
      assertCanUpdateTaskFields(principal, data as Record<string, unknown>);
      opts.onUpdate?.(id, data);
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
    async bulk(principal: Principal, data) {
      data = scopeAll(principal, data);
      opts.onBulk?.(data);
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
    async getEvents(principal, id, eventsOpts) {
      opts.getEventsCalls?.push({ id, opts: eventsOpts });
      if (opts.eventsResult !== undefined) {
        if (opts.eventsResult instanceof Error) throw opts.eventsResult;
        return opts.eventsResult;
      }
      const task = tasks.find((t) => t.id === id);
      if (!task) throw new NotFoundError("task not found");
      // The real service resolves the task through loadAccessible (403).
      assertCanAccessTask({ ...principal, accountId: null }, task);
      return { events: [], total: 0 };
    },
  });
}

/** Build a typed parent app that injects the given auth context (agentId, repos, scopeDegraded). */
function makeParent(
  app: OpenAPIHono<TaskStoreAuthEnv>,
  agentId: string | null,
  repos: string[] | null,
  scopeDegraded = false,
) {
  const parent = new OpenAPIHono<TaskStoreAuthEnv>();
  parent.use("*", async (c, next) => {
    c.set("agentId", agentId);
    c.set("repos", repos);
    if (agentId !== null) c.set("accountId", "acct-test");
    c.set("scopeDegraded", scopeDegraded);
    await next();
  });
  parent.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: err.message }, err.statusCode as 400);
    }
    return c.json({ error: "internal error" }, 500);
  });
  parent.route("/", app);
  return parent;
}

/** Build a typed parent app that injects admin context (agentId=null, repos=null). */
function makeAdminParent(
  app: OpenAPIHono<TaskStoreAuthEnv>,
  scopeDegraded = false,
) {
  return makeParent(app, null, null, scopeDegraded);
}

/** Build a typed parent app that injects agent-token context (agentId set, scoped repos). */
function makeAgentParent(
  app: OpenAPIHono<TaskStoreAuthEnv>,
  agentId: string,
  repos: string[] | null = [],
  scopeDegraded = false,
) {
  return makeParent(app, agentId, repos, scopeDegraded);
}

describe("createTasksRoutes — OpenAPIHono migration (TSM-1.2)", () => {
  it("returns an OpenAPIHono instance", () => {
    const app = createTasksRoutes(fakeTaskService());
    expect(app).toBeInstanceOf(OpenAPIHono);
  });

  it("GET / returns 200 with { tasks, total } shape", async () => {
    const task = makeTask({ id: "t-1" });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAdminParent(app);

    const res = await parent.request("/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tasks: Task[]; total: number };
    expect(Array.isArray(body.tasks)).toBe(true);
    expect(typeof body.total).toBe("number");
  });

  it("GET / includes scopeDegraded: true in the response body when the scope resolver failed upstream", async () => {
    const task = makeTask({ id: "t-1" });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAdminParent(app, true);

    const res = await parent.request("/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tasks: Task[];
      total: number;
      scopeDegraded: boolean;
    };
    expect(body.scopeDegraded).toBe(true);
  });

  it("GET /:id returns 200 with task shape", async () => {
    const task = makeTask({ id: "t-1", assignee: null });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAdminParent(app);

    const res = await parent.request("/t-1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Task;
    expect(body.id).toBe("t-1");
  });

  it("GET /:id returns 404 when task not found", async () => {
    const app = createTasksRoutes(fakeTaskService());
    const parent = makeAdminParent(app);

    const res = await parent.request("/nonexistent");
    expect(res.status).toBe(404);
  });

  it("GET /?owner= surfaces ownerLookup from the service in the response", async () => {
    for (const status of ["ok", "unavailable"] as const) {
      const app = createTasksRoutes(fakeTaskService({ ownerLookup: status }));
      const res = await makeAdminParent(app).request("/?owner=a@example.com");
      expect(res.status).toBe(200);
      expect(((await res.json()) as { ownerLookup?: string }).ownerLookup).toBe(
        status,
      );
    }
  });

  it("GET /?ready=true|state=ready|state=blocked&owner= surfaces ownerLookup and passes the resolved ownerId", async () => {
    for (const status of ["ok", "unavailable"] as const) {
      for (const query of ["ready=true", "state=ready", "state=blocked"]) {
        let received: { owner?: string; ownerId?: string } | undefined;
        const capture = (f: unknown) => {
          received = f as { owner?: string; ownerId?: string };
        };
        const app = createTasksRoutes(
          fakeTaskService({
            ownerLookup: status,
            onListReady: capture,
            onListBlocked: capture,
          }),
        );
        const res = await makeAdminParent(app).request(
          `/?${query}&owner=a@example.com`,
        );
        expect(res.status).toBe(200);
        expect(
          ((await res.json()) as { ownerLookup?: string }).ownerLookup,
        ).toBe(status);
        expect(received?.owner).toBeUndefined();
        expect(received?.ownerId).toBe(status === "ok" ? "mem_a" : "no-match");
      }
    }
  });

  it("GET /?ready=true|state=blocked without owner omits ownerLookup", async () => {
    for (const query of ["ready=true", "state=blocked"]) {
      const app = createTasksRoutes(fakeTaskService({ ownerLookup: "ok" }));
      const res = await makeAdminParent(app).request(`/?${query}`);
      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty("ownerLookup");
    }
  });

  it("GET / without owner omits ownerLookup from the response", async () => {
    const app = createTasksRoutes(fakeTaskService());
    const res = await makeAdminParent(app).request("/");
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("ownerLookup");
  });

  it("GET /?sort=desc passes sort: 'desc' through to taskService.list()", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?sort=desc");
    expect(res.status).toBe(200);
    expect((receivedFilters as { sort?: string }).sort).toBe("desc");
  });

  it("GET / with no sort param passes sort: undefined through to taskService.list() (existing behavior)", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/");
    expect(res.status).toBe(200);
    expect((receivedFilters as { sort?: string }).sort).toBeUndefined();
  });

  it("GET /?sort=asc passes sort: undefined through to taskService.list() (falls through to default ascending)", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?sort=asc");
    expect(res.status).toBe(200);
    expect((receivedFilters as { sort?: string }).sort).toBeUndefined();
  });

  it("GET /?updatedSince=<iso> passes updatedSince through to taskService.list()", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const updatedSince = "2026-07-01T00:00:00.000Z";
    const res = await parent.request(`/?updatedSince=${updatedSince}`);
    expect(res.status).toBe(200);
    expect((receivedFilters as { updatedSince?: string }).updatedSince).toBe(
      updatedSince,
    );
  });

  it("GET /?anchorFrom&anchorTo pass through to taskService.list(); absent they are undefined", async () => {
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [makeTask({ id: "t-1" })],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request(
      "/?anchorFrom=2026-07-01T00:00:00.000Z&anchorTo=2026-07-07T00:00:00.000Z",
    );
    expect(res.status).toBe(200);
    const f = receivedFilters as { anchorFrom?: string; anchorTo?: string };
    expect(f.anchorFrom).toBe("2026-07-01T00:00:00.000Z");
    expect(f.anchorTo).toBe("2026-07-07T00:00:00.000Z");

    await parent.request("/");
    const g = receivedFilters as { anchorFrom?: string; anchorTo?: string };
    expect(g.anchorFrom).toBeUndefined();
    expect(g.anchorTo).toBeUndefined();
  });

  it("GET / with no updatedSince param passes updatedSince: undefined through to taskService.list() (existing behavior)", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/");
    expect(res.status).toBe(200);
    expect(
      (receivedFilters as { updatedSince?: string }).updatedSince,
    ).toBeUndefined();
  });

  it("GET /?updatedSince=not-a-date surfaces the service's BadRequestError as a 400 (not a 500)", async () => {
    const app = createTasksRoutes(
      fakeTaskService({
        onList: () => {
          throw new BadRequestError(
            "updatedSince 'not-a-date' is not a valid ISO timestamp",
          );
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?updatedSince=not-a-date");
    expect(res.status).toBe(400);
  });

  it("GET /?source=entropy-fix passes source through to taskService.list()", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?source=entropy-fix");
    expect(res.status).toBe(200);
    expect((receivedFilters as { source?: string }).source).toBe("entropy-fix");
  });

  it("GET / with no source param passes source: undefined through to taskService.list() (existing behavior)", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/");
    expect(res.status).toBe(200);
    expect((receivedFilters as { source?: string }).source).toBeUndefined();
  });

  it("GET /?hitl=true passes hitl: true through to taskService.list()", async () => {
    const task = makeTask({ id: "t-1", hitl: true });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?hitl=true");
    expect(res.status).toBe(200);
    expect((receivedFilters as { hitl?: boolean }).hitl).toBe(true);
  });

  it("GET /?hitl=false passes hitl: false through to taskService.list()", async () => {
    const task = makeTask({ id: "t-1", hitl: false });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?hitl=false");
    expect(res.status).toBe(200);
    expect((receivedFilters as { hitl?: boolean }).hitl).toBe(false);
  });

  it("GET / with no hitl param passes hitl: undefined through to taskService.list() (existing behavior)", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/");
    expect(res.status).toBe(200);
    expect((receivedFilters as { hitl?: boolean }).hitl).toBeUndefined();
  });

  it("GET /?hitl=garbage rejects with a 400 (invalid enum value, mirrors ?ready= behavior)", async () => {
    const app = createTasksRoutes(fakeTaskService());
    const parent = makeAdminParent(app);

    const res = await parent.request("/?hitl=garbage");
    expect(res.status).toBe(400);
  });

  it("GET /?hasPr=true|false passes hasPr through to taskService.list()", async () => {
    for (const [q, want] of [
      ["true", true],
      ["false", false],
    ] as const) {
      let receivedFilters: unknown;
      const app = createTasksRoutes(
        fakeTaskService({
          tasks: [makeTask({ id: "t-1" })],
          onList: (filters) => {
            receivedFilters = filters;
          },
        }),
      );
      const res = await makeAdminParent(app).request(`/?hasPr=${q}`);
      expect(res.status).toBe(200);
      expect((receivedFilters as { hasPr?: boolean }).hasPr).toBe(want);
    }
  });

  it("GET / without hasPr leaves hasPr undefined; hasPr=garbage is a 400", async () => {
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [makeTask({ id: "t-1" })],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);
    expect((await parent.request("/")).status).toBe(200);
    expect((receivedFilters as { hasPr?: boolean }).hasPr).toBeUndefined();
    expect((await parent.request("/?hasPr=garbage")).status).toBe(400);
  });

  it("GET /?kind=prd passes kind: 'prd' through to taskService.list() (TKD-1.1)", async () => {
    const task = makeTask({ id: "t-1", kind: "prd" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?kind=prd");
    expect(res.status).toBe(200);
    expect((receivedFilters as { kind?: string }).kind).toBe("prd");
  });

  it("GET / with no kind param passes kind: undefined through to taskService.list() (TKD-1.1)", async () => {
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [makeTask({ id: "t-1" })],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/");
    expect(res.status).toBe(200);
    expect((receivedFilters as { kind?: string }).kind).toBeUndefined();
  });

  it("GET /?kind=garbage rejects with a 400 (invalid enum value, mirrors ?hitl= behavior) (TKD-1.1)", async () => {
    const app = createTasksRoutes(fakeTaskService());
    const parent = makeAdminParent(app);

    const res = await parent.request("/?kind=garbage");
    expect(res.status).toBe(400);
  });

  it("POST / forwards kind: 'prd' to taskService.create() and returns it in the response, and GET /:id round-trips it (TKD-1.1)", async () => {
    let received: Record<string, unknown> | undefined;
    const app = createTasksRoutes(
      fakeTaskService({
        onCreate: (data) => {
          received = data as Record<string, unknown>;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const createRes = await parent.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "A PRD",
        status: "pending",
        repo: null,
        kind: "prd",
      }),
    });
    expect(createRes.status).toBe(201);
    expect(received?.kind).toBe("prd");
    const createdBody = (await createRes.json()) as Task & { kind?: string };
    expect(createdBody.kind).toBe("prd");

    const task = makeTask({ id: "t-persisted", kind: "prd" });
    const readApp = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const readParent = makeAdminParent(readApp);
    const getRes = await readParent.request("/t-persisted");
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as Task & { kind?: string };
    expect(getBody.kind).toBe("prd");
  });

  it("GET /distinct returns 200 with { sessions, repos } shape", async () => {
    const app = createTasksRoutes(fakeTaskService());
    const parent = makeAdminParent(app);

    const res = await parent.request("/distinct");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sessions: string[]; repos: string[] };
    expect(Array.isArray(body.sessions)).toBe(true);
    expect(Array.isArray(body.repos)).toBe(true);
  });

  it("GET /distinct returns 200 with an orgs array included alongside sessions/repos", async () => {
    const app = createTasksRoutes(fakeTaskService());
    const parent = makeAdminParent(app);

    const res = await parent.request("/distinct");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessions: string[];
      repos: string[];
      orgs: string[];
    };
    expect(Array.isArray(body.orgs)).toBe(true);
  });

  it("GET /?repo=org/a passes repo: ['org/a'] (single-value, array-wrapped) through to taskService.list()", async () => {
    const task = makeTask({ id: "t-1", repo: "org/a" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?repo=org/a");
    expect(res.status).toBe(200);
    expect((receivedFilters as { repo?: unknown }).repo).toEqual(["org/a"]);
  });

  it("GET /?repo=org/a&repo=org/b passes repo: ['org/a', 'org/b'] through to taskService.list() (multi-value repo)", async () => {
    const taskA = makeTask({ id: "t-1", repo: "org/a" });
    const taskB = makeTask({ id: "t-2", repo: "org/b" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [taskA, taskB],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?repo=org/a&repo=org/b");
    expect(res.status).toBe(200);
    expect((receivedFilters as { repo?: unknown }).repo).toEqual([
      "org/a",
      "org/b",
    ]);
    const body = (await res.json()) as { tasks: Task[]; total: number };
    expect(body.tasks).toHaveLength(2);
  });

  it("GET /?org=app-vitals passes org: ['app-vitals'] through to taskService.list()", async () => {
    const task = makeTask({ id: "t-1", repo: "app-vitals/shipwright" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/?org=app-vitals");
    expect(res.status).toBe(200);
    expect((receivedFilters as { org?: unknown }).org).toEqual(["app-vitals"]);
    const body = (await res.json()) as { tasks: Task[]; total: number };
    expect(body.tasks).toHaveLength(1);
  });

  it("GET / with no repo or org param passes repo: undefined, org: undefined through to taskService.list() (existing behavior)", async () => {
    const task = makeTask({ id: "t-1" });
    let receivedFilters: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/");
    expect(res.status).toBe(200);
    expect((receivedFilters as { repo?: unknown }).repo).toBeUndefined();
    expect((receivedFilters as { org?: unknown }).org).toBeUndefined();
  });
});

describe("POST / (create) — agent-token default assignee (UTA-1.1)", () => {
  it("agent token, no assignee in body -> created task has assignee: null (unassigned pool task)", async () => {
    const app = createTasksRoutes(fakeTaskService());
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "New task",
        status: "pending",
        repo: null,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Task;
    expect(body.assignee).toBeNull();
  });

  it("agent token, explicit assignee in body -> honored, not overwritten to caller's own agentId", async () => {
    const app = createTasksRoutes(fakeTaskService());
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "New task",
        status: "pending",
        repo: null,
        assignee: "some-other-agent",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Task;
    expect(body.assignee).toBe("some-other-agent");
  });
});

describe("POST /bulk — agent-token default assignee (UTA-1.1)", () => {
  it("agent token, tasks with no assignee field -> assignee stays unset/null per task", async () => {
    let received: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        onBulk: (tasks) => {
          received = tasks;
        },
      }),
    );
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/bulk", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        { title: "Task A", status: "pending", repo: null },
        { title: "Task B", status: "pending", repo: null },
      ]),
    });
    expect(res.status).toBe(200);
    const tasks = received as Record<string, unknown>[];
    expect(tasks).toHaveLength(2);
    for (const t of tasks) {
      expect(t.assignee).toBeUndefined();
    }
  });

  it("agent token, explicit assignee per task -> honored, not overwritten", async () => {
    let received: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        onBulk: (tasks) => {
          received = tasks;
        },
      }),
    );
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/bulk", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        {
          title: "Task A",
          status: "pending",
          repo: null,
          assignee: "some-other-agent",
        },
        { title: "Task B", status: "pending", repo: null, assignee: "agent-1" },
      ]),
    });
    expect(res.status).toBe(200);
    const tasks = received as Record<string, unknown>[];
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.assignee).toBe("some-other-agent");
    expect(tasks[1]?.assignee).toBe("agent-1");
  });
});

describe("PATCH /:id — lifecycle field guard (TPL-1.1)", () => {
  it("agent token + claimedBy in body -> 400", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claimedBy: "agent-2" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("/claim");
    expect(body.error).toContain("/release");
  });

  it("agent token + claimedAt in body -> 400", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claimedAt: new Date().toISOString() }),
    });
    expect(res.status).toBe(400);
  });

  it("agent token + heartbeatAt in body -> 400", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ heartbeatAt: new Date().toISOString() }),
    });
    expect(res.status).toBe(400);
  });

  it("agent token + status: 'pending' in body -> 400", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "pending" }),
    });
    expect(res.status).toBe(400);
  });

  it("agent token + status: 'blocked' (control case) -> 200, unaffected", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "blocked" }),
    });
    expect(res.status).toBe(200);
  });

  it("admin token + claimedBy in body -> 200 (admin bypass confirmed)", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAdminParent(app);

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claimedBy: "agent-2" }),
    });
    expect(res.status).toBe(200);
  });
});

describe("PATCH /:id — hitlNotifiedAt handling (HSR-1.6)", () => {
  it("does not 500 when 'hitlNotifiedAt' is sent, and never forwards it to the service update", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    let received: Record<string, unknown> | undefined;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onUpdate: (_id, data) => {
          received = data as Record<string, unknown>;
        },
      }),
    );
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        note: "still writable",
        hitlNotifiedAt: new Date().toISOString(),
      }),
    });
    expect(res.status).not.toBe(500);
    expect(res.status).toBe(200);
    expect(received).toBeDefined();
    expect("hitlNotifiedAt" in (received ?? {})).toBe(false);
  });

  it("leaves 'hitl' writable (Task.hitl is unchanged)", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    let received: Record<string, unknown> | undefined;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onUpdate: (_id, data) => {
          received = data as Record<string, unknown>;
        },
      }),
    );
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hitl: true }),
    });
    expect(res.status).toBe(200);
    expect(received?.hitl).toBe(true);
  });
});

describe("PATCH /:id — requiresHumanApproval handling (RHA-1.4)", () => {
  it("does not 500 when 'requiresHumanApproval' is sent, and never forwards it to the service update", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    let received: Record<string, unknown> | undefined;
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        onUpdate: (_id, data) => {
          received = data as Record<string, unknown>;
        },
      }),
    );
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/t-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        note: "still writable",
        requiresHumanApproval: true,
      }),
    });
    expect(res.status).not.toBe(500);
    expect(res.status).toBe(200);
    expect(received).toBeDefined();
    expect("requiresHumanApproval" in (received ?? {})).toBe(false);
  });
});

describe("POST / and POST /bulk — strip removed 'hitlNotifiedAt' field (HSR-1.1 follow-up)", () => {
  it("POST / does not 500 when 'hitlNotifiedAt' is sent, and never forwards it to the service create", async () => {
    let received: Record<string, unknown> | undefined;
    const app = createTasksRoutes(
      fakeTaskService({
        onCreate: (data) => {
          received = data as Record<string, unknown>;
        },
      }),
    );
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "New task",
        status: "pending",
        repo: null,
        hitlNotifiedAt: new Date().toISOString(),
      }),
    });
    expect(res.status).not.toBe(500);
    expect(res.status).toBe(201);
    expect(received).toBeDefined();
    expect("hitlNotifiedAt" in (received ?? {})).toBe(false);
  });

  it("POST /bulk does not 500 when a task has 'hitlNotifiedAt', and never forwards it to the service bulk", async () => {
    let received: unknown;
    const app = createTasksRoutes(
      fakeTaskService({
        onBulk: (tasks) => {
          received = tasks;
        },
      }),
    );
    const parent = makeAgentParent(app, "agent-1");

    const res = await parent.request("/bulk", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        {
          title: "Task A",
          status: "pending",
          repo: null,
          hitlNotifiedAt: new Date().toISOString(),
        },
      ]),
    });
    expect(res.status).not.toBe(500);
    expect(res.status).toBe(200);
    const tasks = received as Record<string, unknown>[];
    expect(tasks).toHaveLength(1);
    expect("hitlNotifiedAt" in (tasks[0] ?? {})).toBe(false);
  });
});

describe("GET /:id/events (TCS-1.2)", () => {
  it("returns 200 with an events array in ascending `at` order, plus total/limit", async () => {
    const task = makeTask({ id: "t-1" });
    const events = [
      makeEvent({
        id: "event-1",
        taskId: "t-1",
        field: "status",
        oldValue: "pending",
        newValue: "in_progress",
        method: "claim",
        at: "2026-08-17T00:00:00.000Z",
      }),
      makeEvent({
        id: "event-2",
        taskId: "t-1",
        field: "status",
        oldValue: "in_progress",
        newValue: "pending",
        method: "release",
        at: "2026-08-17T01:00:00.000Z",
      }),
    ];
    const app = createTasksRoutes(
      fakeTaskService({ tasks: [task], eventsResult: { events, total: 2 } }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/t-1/events");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      events: TaskEvent[];
      total: number;
      limit: number;
    };
    expect(body.events).toHaveLength(2);
    expect(body.events[0]?.id).toBe("event-1");
    expect(body.events[0]?.at).toBe("2026-08-17T00:00:00.000Z");
    expect(body.events[1]?.id).toBe("event-2");
    expect(body.events[1]?.at).toBe("2026-08-17T01:00:00.000Z");
    expect(body.total).toBe(2);
    expect(typeof body.limit).toBe("number");
    expect(body).not.toHaveProperty("offset");
  });

  it("returns 404 when the task does not exist", async () => {
    const app = createTasksRoutes(fakeTaskService({ tasks: [] }));
    const parent = makeAdminParent(app);

    const res = await parent.request("/missing/events");
    expect(res.status).toBe(404);
  });

  it("returns 200 with an empty array when the task has zero events (not 404)", async () => {
    const task = makeTask({ id: "t-1" });
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        eventsResult: { events: [], total: 0 },
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/t-1/events");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: TaskEvent[]; total: number };
    expect(body.events).toEqual([]);
    expect(body.total).toBe(0);
  });

  it("?limit= parses limit and forwards it to the service", async () => {
    const task = makeTask({ id: "t-1" });
    const getEventsCalls: Array<{
      id: string;
      opts?: { limit?: number };
    }> = [];
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        eventsResult: { events: [], total: 0 },
        getEventsCalls,
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/t-1/events?limit=10");
    expect(res.status).toBe(200);
    expect(getEventsCalls).toHaveLength(1);
    expect(getEventsCalls[0]?.id).toBe("t-1");
    expect(getEventsCalls[0]?.opts?.limit).toBe(10);
  });

  it("without limit leaves it undefined (service applies defaults)", async () => {
    const task = makeTask({ id: "t-1" });
    const getEventsCalls: Array<{
      id: string;
      opts?: { limit?: number };
    }> = [];
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        eventsResult: { events: [], total: 0 },
        getEventsCalls,
      }),
    );
    const parent = makeAdminParent(app);

    const res = await parent.request("/t-1/events");
    expect(res.status).toBe(200);
    expect(getEventsCalls).toHaveLength(1);
    expect(getEventsCalls[0]?.opts?.limit).toBeUndefined();
  });

  it("agent token with no ownership (not assignee/claimant, repo outside scope) -> 403", async () => {
    const task = makeTask({
      id: "t-1",
      assignee: "agent-other",
      claimedBy: "agent-other",
      repo: "acme-inc/backend-api",
    });
    const app = createTasksRoutes(fakeTaskService({ tasks: [task] }));
    const parent = makeAgentParent(app, "agent-1", ["some-other/repo"]);

    const res = await parent.request("/t-1/events");
    expect(res.status).toBe(403);
  });

  it("agent token that is the assignee -> 200 (ownership enforced, not blanket-denied)", async () => {
    const task = makeTask({ id: "t-1", assignee: "agent-1" });
    const app = createTasksRoutes(
      fakeTaskService({
        tasks: [task],
        eventsResult: { events: [], total: 0 },
      }),
    );
    const parent = makeAgentParent(app, "agent-1", []);

    const res = await parent.request("/t-1/events");
    expect(res.status).toBe(200);
  });
});

// ─── Unknown query parameters (PLU-1.1) ───────────────────────────────────────

describe("GET /tasks unknown query parameters (PLU-1.1)", () => {
  it("rejects ?offset with a 400 now that offset pagination is removed (TPG-3.1)", async () => {
    const parent = makeAdminParent(createTasksRoutes(fakeTaskService()));
    const res = await parent.request("/?offset=5");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("offset");
  });

  it("returns 400 naming an unrecognised parameter", async () => {
    const parent = makeAdminParent(createTasksRoutes(fakeTaskService()));
    const res = await parent.request("/?bogus=1");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("bogus");
  });

  it("rejects an unknown parameter on the ready and blocked branches too", async () => {
    const parent = makeAdminParent(createTasksRoutes(fakeTaskService()));
    for (const qs of ["ready=true&sesion=x", "state=blocked&sesion=x"]) {
      const res = await parent.request(`/?${qs}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("sesion");
    }
  });

  it("accepts every parameter documented in the OpenAPI schema", async () => {
    const spec = buildTaskStoreSpec() as {
      paths: Record<string, { get?: { parameters?: SpecParam[] } }>;
    };
    const params = spec.paths["/tasks"]?.get?.parameters ?? [];
    expect(params.length).toBeGreaterThan(0);
    for (const p of params) {
      const parent = makeAdminParent(createTasksRoutes(fakeTaskService()));
      const res = await parent.request(
        `/?${encodeURIComponent(p.name)}=${encodeURIComponent(sampleValue(p))}`,
      );
      expect(`${p.name}:${res.status}`).toBe(`${p.name}:200`);
    }
  });
});

describe("GET /tasks claimState / claimExpiresAt (SLC-26.1)", () => {
  const minutesAgo = (m: number) =>
    new Date(Date.now() - m * 60_000).toISOString();

  it("list and get-by-id carry claimState and claimExpiresAt", async () => {
    const hb = minutesAgo(2);
    const app = makeAdminParent(
      createTasksRoutes(
        fakeTaskService({
          tasks: [
            makeTask({
              id: "claimed",
              claimedAt: minutesAgo(90),
              heartbeatAt: hb,
            }),
            makeTask({
              id: "old",
              claimedAt: minutesAgo(120),
              heartbeatAt: null,
            }),
            makeTask({ id: "free" }),
          ],
        }),
      ),
    );
    const list = (await (await app.request("/")).json()) as {
      tasks: Array<{
        id: string;
        claimState: string;
        claimExpiresAt: string | null;
      }>;
    };
    const byId = Object.fromEntries(list.tasks.map((t) => [t.id, t]));
    expect(byId.claimed?.claimState).toBe("fresh");
    expect(byId.claimed?.claimExpiresAt).toBe(
      new Date(new Date(hb).getTime() + 3_900_000).toISOString(),
    );
    expect(byId.old?.claimState).toBe("stale");
    expect(byId.free?.claimState).toBe("none");
    expect(byId.free?.claimExpiresAt).toBeNull();

    const one = (await (await app.request("/old")).json()) as {
      claimState: string;
    };
    expect(one.claimState).toBe("stale");
  });

  it("?fields= omits claimState unless named, and computes it when named", async () => {
    const app = makeAdminParent(
      createTasksRoutes(
        fakeTaskService({
          tasks: [
            makeTask({ id: "t", claimedAt: minutesAgo(40), heartbeatAt: null }),
          ],
        }),
      ),
    );
    const plain = (await (await app.request("/?fields=status")).json()) as {
      tasks: Array<Record<string, unknown>>;
    };
    expect(plain.tasks[0]).toEqual({ id: "t", status: "pending" });
    const named = (await (
      await app.request("/?fields=claimState,claimExpiresAt")
    ).json()) as { tasks: Array<Record<string, unknown>> };
    expect(named.tasks[0]?.claimState).toBe("aging");
    expect(typeof named.tasks[0]?.claimExpiresAt).toBe("string");
  });
});
