import { describe, expect, it } from "bun:test";
import { assertCanUpdateTaskFields, type Principal } from "./access-policy.ts";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { ownedGet } from "./fake-owned-get.ts";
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

// ─── Constants ────────────────────────────────────────────────────────────────

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const AGENT_ID = "agent-1";

// ─── Fakes ────────────────────────────────────────────────────────────────────

function fakeAdminTokenService(): TokenServiceLike {
  return {
    async create(_principal: Principal, label?: string, agentId?: string) {
      return {
        token: {
          id: "tok-admin",
          token: "hash",
          label: label ?? null,
          agentId: agentId ?? null,
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw: string) {
      return raw === ADMIN_TOKEN ? { id: "tok-admin", agentId: null } : null;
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

/** Builds an agent token service where the agent is scoped to the given repos. */
function fakeAgentTokenService(_scopedRepos: string[]): TokenServiceLike {
  return {
    async create(_principal: Principal, label?: string, agentId?: string) {
      return {
        token: {
          id: "tok-agent",
          token: "hash",
          label: label ?? null,
          agentId: agentId ?? AGENT_ID,
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw: string) {
      return raw === AGENT_TOKEN
        ? { id: "tok-agent", agentId: AGENT_ID }
        : null;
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
    assignee: AGENT_ID,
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

function fakeTaskService(
  opts: { getResult?: Task | null } = {},
): TaskServiceLike {
  return {
    async closeUnstarted() {
      throw new Error("not implemented");
    },
    async markMergedByPr() {
      return { updated: [], unchanged: [], skipped: [] };
    },
    async list(
      _principal: Principal,
      _filters?: TaskListFilters,
    ): Promise<TaskListResult> {
      return { tasks: [], total: 0, limit: 50 };
    },
    async listReady() {
      return [];
    },
    async listBlocked() {
      return [];
    },
    get: ownedGet(async (id: string) => {
      if ("getResult" in opts)
        return opts.getResult ? withBlockedBy(opts.getResult) : null;
      return withBlockedBy(makeTask({ id }));
    }),
    async create(principal: Principal, data) {
      data = scopeOne(principal, data);
      return makeTask({ ...(data as Partial<Task>), id: "created-1" });
    },
    async update(principal: Principal, id, data) {
      assertCanUpdateTaskFields(principal, data as Record<string, unknown>);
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
    async distinct(
      _principal: Principal,
    ): Promise<{ sessions: string[]; repos: string[]; orgs: string[] }> {
      return Promise.resolve({ sessions: [], repos: [], orgs: [] });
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
  };
}

function adminAuth(): Record<string, string> {
  return { Authorization: `Bearer ${ADMIN_TOKEN}` };
}

function agentAuth(): Record<string, string> {
  return { Authorization: `Bearer ${AGENT_TOKEN}` };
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

/** Build app with admin token and optional scope resolver for the agent token. */
function makeAdminApp(deps: { taskService?: TaskServiceLike } = {}) {
  return createTaskStoreApp({
    taskService: deps.taskService ?? fakeTaskService(),
    tokenService: fakeAdminTokenService(),
    sessionService: fakeSessionService(),
    // account-consistency-7.1: admin creates need an account.
    accountLookup: createStandaloneAccountLookup("default"),
  });
}

/** Build app with agent token scoped to the given repos. */
function makeAgentApp(
  scopedRepos: string[],
  deps: { taskService?: TaskServiceLike } = {},
) {
  const tokenService = fakeAgentTokenService(scopedRepos);
  return createTaskStoreApp({
    taskService: deps.taskService ?? fakeTaskService(),
    tokenService,
    sessionService: fakeSessionService(),
    // Scope resolver returns the repos and account the agent was configured
    // with (an unassigned agent would have no access).
    scopeResolver: async (_agentId: string) => ({
      repos: scopedRepos,
      accountId: "default",
    }),
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("org/repo format validation — POST /tokens", () => {
  // repos field is not yet persisted (no TaskToken.repos column) — it is
  // silently ignored. Validation is deferred until persistence lands.

  it("silently ignores repos field with invalid format and returns 201", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tokens", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        label: "ci",
        agentId: "agent-1",
        repos: ["myrepo"],
      }),
    });
    expect(res.status).toBe(201);
  });

  it("silently ignores repos field with valid org/repo format and returns 201", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tokens", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        label: "ci",
        agentId: "agent-1",
        repos: ["example-org/my-service"],
      }),
    });
    expect(res.status).toBe(201);
  });

  it("accepts requests without a repos field", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tokens", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "no-repos" }),
    });
    expect(res.status).toBe(201);
  });
});

describe("org/repo format validation — POST /tasks", () => {
  it("rejects repo without a slash with 400", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ title: "T", status: "pending", repo: "myrepo" }),
    });
    expect(res.status).toBe(400);
  });

  it("accepts valid org/repo format for admin token → 201", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        title: "T",
        status: "pending",
        repo: "example-org/my-service",
      }),
    });
    expect(res.status).toBe(201);
  });

  it("rejects POST /tasks without a repo field → 400", async () => {
    const app = makeAgentApp(["example-org/my-service"]);
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({ title: "T", status: "pending" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe(
      "repo key is required (null is valid for unscoped tasks)",
    );
  });
});

describe("org/repo scope validation — POST /tasks (agent tokens)", () => {
  it("rejects repo outside agent scope with 400", async () => {
    // Agent is scoped to 'app-vitals/shipwright', tries to create task for 'example-org/my-service'
    const app = makeAgentApp(["app-vitals/shipwright"]);
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        title: "T",
        status: "pending",
        repo: "example-org/my-service",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("accepts repo within agent scope → 201", async () => {
    const app = makeAgentApp(["example-org/my-service"]);
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        title: "T",
        status: "pending",
        repo: "example-org/my-service",
      }),
    });
    expect(res.status).toBe(201);
  });

  it("admin token bypasses scope check but still gets format validation → 400 on bad format", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ title: "T", status: "pending", repo: "no-slash" }),
    });
    expect(res.status).toBe(400);
  });

  it("admin token with valid org/repo bypasses scope check → 201", async () => {
    // Admin token has no scope — any valid org/repo is allowed
    const app = makeAdminApp();
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        title: "T",
        status: "pending",
        repo: "example-org/my-service",
      }),
    });
    expect(res.status).toBe(201);
  });
});

describe("org/repo validation — POST /tasks/bulk", () => {
  it("rejects bulk payload with an invalid repo format → 400", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tasks/bulk", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify([
        { title: "T1", status: "pending", repo: "example-org/my-service" },
        { title: "T2", status: "pending", repo: "bad-repo" },
      ]),
    });
    expect(res.status).toBe(400);
  });

  it("accepts bulk payload with all valid repos → 200", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tasks/bulk", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify([
        { title: "T1", status: "pending", repo: "example-org/my-service" },
        { title: "T2", status: "pending", repo: "app-vitals/shipwright" },
      ]),
    });
    expect(res.status).toBe(200);
  });

  it("accepts tasks with null repo in bulk → 200", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tasks/bulk", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify([
        { title: "T1", status: "pending", repo: null },
        { title: "T2", status: "pending", repo: null },
      ]),
    });
    expect(res.status).toBe(200);
  });

  it("agent token rejects bulk task with repo outside scope → 400", async () => {
    const app = makeAgentApp(["app-vitals/shipwright"]);
    const res = await app.request("/tasks/bulk", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify([
        { title: "T1", status: "pending", repo: "example-org/my-service" },
      ]),
    });
    expect(res.status).toBe(400);
  });

  it("rejects POST /tasks/bulk when any task missing repo → 400", async () => {
    const app = makeAdminApp();
    const res = await app.request("/tasks/bulk", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify([
        { title: "T1", status: "pending", repo: "example-org/my-service" },
        { title: "T2", status: "pending" },
      ]),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe(
      "repo key is required (null is valid for unscoped tasks)",
    );
  });
});

describe("org/repo validation — PATCH /tasks/:id", () => {
  it("rejects patch with invalid repo format → 400", async () => {
    const app = makeAdminApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", assignee: null }),
      }),
    });
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ repo: "no-slash" }),
    });
    expect(res.status).toBe(400);
  });

  it("accepts patch with valid repo format → 200", async () => {
    const app = makeAdminApp({
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", assignee: null }),
      }),
    });
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ repo: "example-org/my-service" }),
    });
    expect(res.status).toBe(200);
  });

  it("agent token rejects patch with repo outside scope → 400", async () => {
    const app = makeAgentApp(["app-vitals/shipwright"], {
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", assignee: AGENT_ID }),
      }),
    });
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({ repo: "example-org/my-service" }),
    });
    expect(res.status).toBe(400);
  });

  it("agent token accepts patch with repo within scope → 200", async () => {
    const app = makeAgentApp(["example-org/my-service"], {
      taskService: fakeTaskService({
        getResult: makeTask({ id: "task-1", assignee: AGENT_ID }),
      }),
    });
    const res = await app.request("/tasks/task-1", {
      method: "PATCH",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({ repo: "example-org/my-service" }),
    });
    expect(res.status).toBe(200);
  });
});
