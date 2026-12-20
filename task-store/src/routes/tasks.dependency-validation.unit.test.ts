/**
 * task-store/src/routes/tasks.dependency-validation.unit.test.ts
 *
 * Dependency-suffix + `@`-in-id validation at every write path: create, PATCH,
 * bulk, and the shared validateBulkTasks() the session plan POST calls.
 */

import { describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { Principal } from "../access-policy.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { ApiError, BadRequestError } from "../errors.ts";
import type { TaskServiceLike } from "../task-service.ts";
import { scopeAll } from "../test-principal.ts";
import { createTasksRoutes, validateBulkTasks } from "./tasks.ts";

const stored = { id: "t-1", status: "pending", repo: null, dependencies: [] };

const service = {
  async get(id: string) {
    return { ...stored, id, blockedBy: [] };
  },
  async create(data: Record<string, unknown>) {
    return { ...stored, ...data };
  },
  async update(id: string, data: Record<string, unknown>) {
    return { ...stored, ...data, id };
  },
  async bulk(principal: Principal, data: unknown[]) {
    data = scopeAll(principal, data);
    return { inserted: data.length, updated: 0, skipped: [] };
  },
} as unknown as TaskServiceLike;

function app() {
  const parent = new OpenAPIHono<TaskStoreAuthEnv>();
  parent.use("*", async (c, next) => {
    c.set("agentId", null);
    c.set("repos", null);
    c.set("scopeDegraded", false);
    await next();
  });
  parent.onError((err, c) =>
    err instanceof ApiError
      ? c.json({ error: err.message }, err.statusCode as 400)
      : c.json({ error: "internal error" }, 500),
  );
  parent.route("/", createTasksRoutes(service));
  return parent;
}

const send = (method: string, path: string, body: unknown) =>
  app().request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const mk = (extra: Record<string, unknown>) => ({
  id: "t-new",
  title: "t",
  status: "pending",
  repo: null,
  ...extra,
});

const ACCEPT = [["B"], ["B@released"], ["B@deployed"], ["A", "B@deployed"]];
const REJECT = [["B@merged"], ["B@"], ["@released"], ["B@released@deployed"]];

describe("create", () => {
  it("rejects an id containing @", async () => {
    const res = await send("POST", "/", mk({ id: "t@1" }));
    expect(res.status).toBe(400);
  });
  for (const deps of ACCEPT) {
    it(`accepts ${JSON.stringify(deps)}`, async () => {
      expect((await send("POST", "/", mk({ dependencies: deps }))).status).toBe(
        201,
      );
    });
  }
  for (const deps of REJECT) {
    it(`rejects ${JSON.stringify(deps)} naming the entry`, async () => {
      const res = await send("POST", "/", mk({ dependencies: deps }));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(
        `'${deps[0]}'`,
      );
    });
  }
});

describe("PATCH", () => {
  for (const deps of ACCEPT) {
    it(`accepts ${JSON.stringify(deps)}`, async () => {
      expect((await send("PATCH", "/t-1", { dependencies: deps })).status).toBe(
        200,
      );
    });
  }
  for (const deps of REJECT) {
    it(`rejects ${JSON.stringify(deps)}`, async () => {
      expect((await send("PATCH", "/t-1", { dependencies: deps })).status).toBe(
        400,
      );
    });
  }
});

describe("bulk", () => {
  for (const deps of ACCEPT) {
    it(`accepts ${JSON.stringify(deps)}`, async () => {
      expect(
        (await send("POST", "/bulk", [mk({ dependencies: deps })])).status,
      ).toBe(200);
    });
  }
  for (const deps of REJECT) {
    it(`rejects ${JSON.stringify(deps)}`, async () => {
      expect(
        (await send("POST", "/bulk", [mk({ dependencies: deps })])).status,
      ).toBe(400);
    });
  }
  it("rejects an id containing @", async () => {
    expect((await send("POST", "/bulk", [mk({ id: "a@b" })])).status).toBe(400);
  });
});

// POST /sessions/{slug}/plan validates its tasks through validateBulkTasks
// (routes/sessions.ts), so the plan path is covered by these cases.
describe("validateBulkTasks (session plan POST path)", () => {
  for (const deps of ACCEPT) {
    it(`accepts ${JSON.stringify(deps)}`, () => {
      expect(() =>
        validateBulkTasks([mk({ dependencies: deps })]),
      ).not.toThrow();
    });
  }
  for (const deps of REJECT) {
    it(`rejects ${JSON.stringify(deps)}`, () => {
      expect(() => validateBulkTasks([mk({ dependencies: deps })])).toThrow(
        BadRequestError,
      );
    });
  }
  it("rejects an id containing @", () => {
    expect(() => validateBulkTasks([mk({ id: "a@b" })])).toThrow(
      BadRequestError,
    );
  });
});
