/**
 * task-store/src/tasks.fields.smoke.test.ts
 *
 * HTTP-contract smoke tests for GET /tasks?fields= (projection shape, unknown
 * field 400, limit rule, forwarding). In-process via app.request().
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskListFilters, TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const ADMIN = { Authorization: "Bearer admin-token" };

const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("not implemented");
  },
  async validate(raw: string) {
    return raw === "admin-token" ? { id: "tok-1", agentId: null } : null;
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

/** A full-width row, as the service returns it (sort fields included). */
const ROW = {
  id: "t1",
  title: "T",
  status: "pending",
  repo: "org/r",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  blockedBy: [],
};

function makeApp(captured: TaskListFilters[] = []) {
  const taskService = new Proxy(
    {
      async list(_principal: Principal, filters?: TaskListFilters) {
        captured.push({ ...filters });
        return {
          tasks: [{ ...ROW }],
          total: 1,
          limit: filters?.limit ?? 50,
          nextCursor: null,
        };
      },
    } as unknown as TaskServiceLike,
    {
      get(target, prop) {
        if (prop in target)
          return (target as unknown as Record<string | symbol, unknown>)[prop];
        return async () => {
          throw new Error(`not implemented: ${String(prop)}`);
        };
      },
    },
  );
  return createTaskStoreApp({
    taskService,
    tokenService,
    sessionService: {} as SessionServiceLike,
  });
}

describe("GET /tasks?fields= (smoke)", () => {
  it("returns exactly id plus the requested fields, envelope unchanged", async () => {
    const res = await makeApp().request("/tasks?fields=status,repo", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "limit",
      "nextCursor",
      "scopeDegraded",
      "tasks",
      "total",
    ]);
    expect(body.tasks).toEqual([
      { id: "t1", status: "pending", repo: "org/r" },
    ]);
  });

  it("strips the internal cursor sort fields unless requested", async () => {
    const res = await makeApp().request("/tasks?fields=createdAt", {
      headers: ADMIN,
    });
    const body = (await res.json()) as { tasks: Record<string, unknown>[] };
    expect(Object.keys(body.tasks[0] ?? {})).toEqual(["id", "createdAt"]);
  });

  it("forwards the parsed projection to list()", async () => {
    const captured: TaskListFilters[] = [];
    await makeApp(captured).request("/tasks?fields=status,blockedBy", {
      headers: ADMIN,
    });
    expect(captured[0]?.fields?.requested).toEqual(["status", "blockedBy"]);
    expect(captured[0]?.fields?.derived.has("blockedBy")).toBe(true);
  });

  it("does not pass a projection without fields, and leaves records untouched", async () => {
    const captured: TaskListFilters[] = [];
    const res = await makeApp(captured).request("/tasks", { headers: ADMIN });
    expect(captured[0]?.fields).toBeUndefined();
    const body = (await res.json()) as { tasks: Record<string, unknown>[] };
    expect(Object.keys(body.tasks[0] ?? {}).sort()).toEqual(
      Object.keys(ROW).sort(),
    );
  });

  it("400s on an unknown field and names it", async () => {
    const res = await makeApp().request("/tasks?fields=status,bogus", {
      headers: ADMIN,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("bogus");
  });

  it("accepts limit=1000 with fields and rejects 1001", async () => {
    const app = makeApp();
    expect(
      (await app.request("/tasks?fields=status&limit=1000", { headers: ADMIN }))
        .status,
    ).toBe(200);
    expect(
      (await app.request("/tasks?fields=status&limit=1001", { headers: ADMIN }))
        .status,
    ).toBe(400);
  });

  it("leaves the limit rule unchanged without fields", async () => {
    const captured: TaskListFilters[] = [];
    const res = await makeApp(captured).request("/tasks?limit=5000", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    expect(captured[0]?.limit).toBe(5000);
  });
});
