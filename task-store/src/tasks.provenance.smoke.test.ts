/**
 * task-store/src/tasks.provenance.smoke.test.ts
 *
 * PLU-2.5 route contracts: POST /tasks, POST /tasks/bulk and PATCH /tasks/:id
 * validate owner / planDocumentId / specDocumentId / originKind / originRef,
 * and GET /tasks threads the owner and originKind filters to the service
 * (an unknown originKind is a 400).
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { ownedGet } from "./fake-owned-get.ts";
import type { Task } from "./index.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskListFilters, TaskServiceLike } from "./task-service.ts";
import { scopeAll, scopeOne } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKEN = "valid-token";

const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("unused");
  },
  async validate(raw: string) {
    return raw === TOKEN ? { id: "tok-1", agentId: null } : null;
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

const sessionService = {} as SessionServiceLike;

function makeApp(captured: {
  filters: TaskListFilters[];
  created: unknown[];
  bulk: unknown[];
  updated: unknown[];
}) {
  const taskService = {
    async list(_principal: Principal, filters?: TaskListFilters) {
      if (filters) captured.filters.push({ ...filters });
      return { tasks: [], total: 0, limit: 50 };
    },
    async create(principal: Principal, data: unknown) {
      data = scopeOne(principal, data);
      captured.created.push(data);
      return { id: "created-1", ...(data as object) } as unknown as Task;
    },
    async bulk(principal: Principal, tasks: unknown[]) {
      tasks = scopeAll(principal, tasks);
      captured.bulk.push(...tasks);
      return { inserted: tasks.length, updated: 0, skipped: [] };
    },
    get: ownedGet(async (id: string) => {
      return { id, assignee: null, claimedBy: null, repo: null, blockedBy: [] };
    }),
    async update(_principal: Principal, id: string, data: unknown) {
      captured.updated.push(data);
      return { id, ...(data as object) };
    },
  } as unknown as TaskServiceLike;
  return createTaskStoreApp({
    taskService,
    tokenService,
    sessionService,
    // account-consistency-7.1: admin creates need an account.
    accountLookup: createStandaloneAccountLookup("default"),
  });
}

function fresh() {
  return { filters: [], created: [], bulk: [], updated: [] } as {
    filters: TaskListFilters[];
    created: unknown[];
    bulk: unknown[];
    updated: unknown[];
  };
}

function send(
  app: ReturnType<typeof makeApp>,
  path: string,
  method: string,
  payload?: unknown,
) {
  return app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

const base = { title: "T", status: "pending", repo: null };
const provenance = {
  planDocumentId: "doc-1",
  specDocumentId: "doc-2",
  originKind: "skill",
  originRef: "plan-session",
};

describe("task provenance fields (smoke)", () => {
  it("POST /tasks accepts and forwards the five fields", async () => {
    const cap = fresh();
    const res = await send(makeApp(cap), "/tasks", "POST", {
      ...base,
      ...provenance,
    });
    expect(res.status).toBe(201);
    expect(cap.created[0]).toMatchObject(provenance);
    expect(await res.json()).toMatchObject(provenance);
  });

  it("POST /tasks rejects originKind bogus with 400", async () => {
    const res = await send(makeApp(fresh()), "/tasks", "POST", {
      ...base,
      originKind: "bogus",
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("originKind");
  });

  it("POST /tasks accepts and ignores any owner shape (ACM-8.6)", async () => {
    const cap = fresh();
    const res = await send(makeApp(cap), "/tasks", "POST", {
      ...base,
      owner: 5,
      ownerType: "team",
    });
    expect(res.status).toBe(201);
    expect(cap.created[0]).not.toHaveProperty("owner");
    expect(cap.created[0]).not.toHaveProperty("ownerType");
  });

  it("POST /tasks/bulk validates every item", async () => {
    const cap = fresh();
    const ok = await send(makeApp(cap), "/tasks/bulk", "POST", [
      { ...base, ...provenance },
    ]);
    expect(ok.status).toBe(200);
    expect(cap.bulk[0]).toMatchObject(provenance);
    const bad = await send(makeApp(fresh()), "/tasks/bulk", "POST", [
      base,
      { ...base, originKind: "bogus" },
    ]);
    expect(bad.status).toBe(400);
  });

  it("PATCH accepts the fields, nulls included, and rejects a bogus kind", async () => {
    const cap = fresh();
    const ok = await send(makeApp(cap), "/tasks/task-1", "PATCH", provenance);
    expect(ok.status).toBe(200);
    expect(cap.updated[0]).toMatchObject(provenance);
    const nulls = await send(makeApp(fresh()), "/tasks/task-1", "PATCH", {
      originKind: null,
      originRef: null,
    });
    expect(nulls.status).toBe(200);
    const bad = await send(makeApp(fresh()), "/tasks/task-1", "PATCH", {
      originKind: "bogus",
    });
    expect(bad.status).toBe(400);
  });

  it("GET /tasks threads owner and originKind to the service", async () => {
    const cap = fresh();
    const res = await send(
      makeApp(cap),
      "/tasks?owner=a@example.com&originKind=cron",
      "GET",
    );
    expect(res.status).toBe(200);
    expect(cap.filters[0]).toMatchObject({
      owner: "a@example.com",
      originKind: "cron",
    });
  });

  it("GET /tasks threads ownerId to the service (ACM-3.3)", async () => {
    const cap = fresh();
    const res = await send(makeApp(cap), "/tasks?ownerId=mem_1", "GET");
    expect(res.status).toBe(200);
    expect(cap.filters[0]).toMatchObject({ ownerId: "mem_1" });
  });

  it("GET /tasks?originKind=bogus is a 400", async () => {
    const res = await send(makeApp(fresh()), "/tasks?originKind=bogus", "GET");
    expect(res.status).toBe(400);
  });

  it("old-shape owner fields on create, bulk and patch succeed and are not forwarded (ACM-8.6)", async () => {
    const cap = fresh();
    const app = makeApp(cap);
    const owner = {
      owner: "old@example.com",
      ownerId: "mem_1",
      ownerType: "user",
    };
    expect(
      (await send(app, "/tasks", "POST", { ...base, ...owner })).status,
    ).toBe(201);
    expect(
      (await send(app, "/tasks/bulk", "POST", [{ ...base, ...owner }])).status,
    ).toBe(200);
    expect(
      (
        await send(app, "/tasks/task-1", "PATCH", {
          ...owner,
          priority: "high",
        })
      ).status,
    ).toBe(200);
    for (const written of [cap.created[0], cap.bulk[0], cap.updated[0]]) {
      for (const k of ["owner", "ownerId", "ownerType"]) {
        expect(written).not.toHaveProperty(k);
      }
    }
  });
});
