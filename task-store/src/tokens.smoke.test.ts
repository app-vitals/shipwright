/**
 * task-store/src/tokens.smoke.test.ts
 *
 * Smoke tests for token management routes (POST, GET, DELETE, PATCH).
 * Tests token CRUD operations via in-process `app.request()`.
 *
 * Covers:
 *   - POST /tokens: create token (admin only)
 *   - GET /tokens: list tokens (admin only)
 *   - DELETE /tokens/:id: revoke token (admin only)
 *   - PATCH /tokens/:id: update label/agentId (admin only)
 *   - 403 when agent token attempts token management
 *   - 404 when updating/deleting non-existent token
 *   - 400 when updating a revoked token
 */

import { describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  assertAdminForbidden,
  type Principal,
  SYSTEM_PRINCIPAL,
} from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { NotFoundError } from "./errors.ts";
import { fakeTokenPrisma } from "./fake-token-prisma.ts";
import { createTokensRoutes } from "./routes/tokens.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import { scopeOne } from "./test-principal.ts";
import {
  type TaskToken,
  TaskTokenService,
  type TokenServiceLike,
} from "./token-service.ts";

/** No-op SessionService double — session routes aren't under test here. */
function fakeSessionService(): SessionServiceLike {
  return {
    async list() {
      return { sessions: [], total: 0, limit: 50 };
    },
    async get() {
      throw new NotFoundError("task not found");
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

// ─── Constants ────────────────────────────────────────────────────────────────

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";

// ─── Fakes ────────────────────────────────────────────────────────────────────

interface FakeTokenServiceOpts {
  revokedTokenId?: string;
}

function fakeAdminTokenService(
  opts: FakeTokenServiceOpts = {},
): TokenServiceLike {
  return {
    async create(_principal: Principal, label?: string, agentId?: string) {
      return {
        token: {
          id: "tok-new",
          token: "hash-new",
          label: label ?? null,
          agentId: agentId ?? null,
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw-token-value",
      };
    },
    async validate(raw: string) {
      return raw === ADMIN_TOKEN ? { id: "tok-admin", agentId: null } : null;
    },
    async revoke(_principal: Principal, tokenId: string) {
      if (tokenId === "nonexistent") return null;
      return {
        id: tokenId,
        token: "hash",
        label: "old-label",
        agentId: null,
        createdAt: new Date(),
        revokedAt: new Date(),
        lastUsedAt: null,
      };
    },
    async list() {
      return [
        {
          id: "tok-1",
          token: "hash-1",
          label: "ci",
          agentId: null,
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        {
          id: "tok-2",
          token: "hash-2",
          label: "prod-agent",
          agentId: "agent-prod",
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
      ];
    },
    async update(
      _principal: Principal,
      tokenId: string,
      data: { label?: string; agentId?: string },
    ) {
      // Simulate a revoked token
      if (opts.revokedTokenId && tokenId === opts.revokedTokenId) {
        const error = new Error("token is revoked");
        (error as { code?: string }).code = "REVOKED";
        throw error;
      }

      // Simulate not found
      if (tokenId === "nonexistent") return null;

      // Simulate successful update
      return {
        id: tokenId,
        token: "hash",
        label: data.label ?? "updated",
        agentId: data.agentId ?? null,
        createdAt: new Date(),
        revokedAt: null,
        lastUsedAt: null,
      };
    },
  };
}

/** Mirrors TokenService: token management is admin-only. */
const denyNonAdmin = (principal: Principal) =>
  assertAdminForbidden(principal, "token management requires an admin token");

function fakeAgentTokenService(): TokenServiceLike {
  return {
    async create(principal: Principal, label?: string, agentId?: string) {
      denyNonAdmin(principal);
      return {
        token: {
          id: "tok-agent",
          token: "hash-agent",
          label: label ?? null,
          agentId: agentId ?? "agent-1",
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw-agent",
      };
    },
    async validate(raw: string) {
      return raw === AGENT_TOKEN
        ? { id: "tok-agent", agentId: "agent-1" }
        : null;
    },
    async revoke(principal: Principal) {
      denyNonAdmin(principal);
      denyNonAdmin(principal);
      return null;
    },
    async list(principal: Principal) {
      denyNonAdmin(principal);
      return [];
    },
    async update(principal: Principal) {
      denyNonAdmin(principal);
      denyNonAdmin(principal);
      return null;
    },
  };
}

function fakeTaskService(): TaskServiceLike {
  return {
    async closeUnstarted() {
      throw new Error("not implemented");
    },
    async markMergedByPr() {
      return { updated: [], unchanged: [], skipped: [] };
    },
    async list() {
      return { tasks: [], total: 0, limit: 50 };
    },
    async listReady() {
      return [];
    },
    async listBlocked() {
      return [];
    },
    async distinct() {
      return { sessions: [], repos: [], orgs: [] };
    },
    async get() {
      throw new NotFoundError("task not found");
    },
    async create(principal: Principal, data) {
      data = scopeOne(principal, data);
      return data as never;
    },
    async bulk() {
      return { inserted: 0, updated: 0, skipped: [] };
    },
    async update(_principal: Principal, _id, data) {
      return data as never;
    },
    async remove() {},
    async claim() {
      return null as never;
    },
    async heartbeat() {
      return null as never;
    },
    async complete() {
      return null as never;
    },
    async fail() {
      return null as never;
    },
    async release() {
      return null as never;
    },
    async recordSkip() {
      return null as never;
    },
    async resetSkip() {
      return null as never;
    },
    async unblock() {
      return null as never;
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

function makeApp(opts: { tokenService?: TokenServiceLike } = {}) {
  return createTaskStoreApp({
    taskService: fakeTaskService(),
    tokenService: opts.tokenService ?? fakeAdminTokenService(),
    sessionService: fakeSessionService(),
  });
}

function auth(token: string = ADMIN_TOKEN) {
  return { Authorization: `Bearer ${token}` };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("PATCH /tokens/:id", () => {
  it("returns 200 with updated token when label is changed", async () => {
    const app = makeApp();
    const res = await app.request("/tokens/tok-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "new-label" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskToken;
    expect(body.label).toBe("new-label");
    expect(body.id).toBe("tok-1");
  });

  it("returns 200 with updated token when agentId is changed", async () => {
    const app = makeApp();
    const res = await app.request("/tokens/tok-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ agentId: "new-agent" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskToken;
    expect(body.agentId).toBe("new-agent");
    expect(body.id).toBe("tok-1");
  });

  it("returns 200 with updated token when both label and agentId are changed", async () => {
    const app = makeApp();
    const res = await app.request("/tokens/tok-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "new-label", agentId: "new-agent" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskToken;
    expect(body.label).toBe("new-label");
    expect(body.agentId).toBe("new-agent");
    expect(body.id).toBe("tok-1");
  });

  it("returns 404 when token does not exist", async () => {
    const app = makeApp();
    const res = await app.request("/tokens/nonexistent", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "new-label" }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 when token is revoked", async () => {
    const app = makeApp({
      tokenService: fakeAdminTokenService({ revokedTokenId: "tok-revoked" }),
    });
    const res = await app.request("/tokens/tok-revoked", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "new-label" }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 403 when agent token attempts to update", async () => {
    const app = makeApp({ tokenService: fakeAgentTokenService() });
    const res = await app.request("/tokens/tok-1", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "new-label" }),
    });
    expect(res.status).toBe(403);
  });

  it("never returns the raw token value", async () => {
    const app = makeApp();
    const res = await app.request("/tokens/tok-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "new-label" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.rawToken).toBeUndefined();
  });
});

// ─── OpenAPIHono instance check ───────────────────────────────────────────────

describe("GET /tokens lastUsedAt", () => {
  it("returns the last-used time, and null for a token never used", async () => {
    const { prisma } = fakeTokenPrisma();
    const tokenService = new TaskTokenService(prisma, {
      now: () => new Date("2030-01-01T12:00:00.000Z"),
    });
    const { rawToken } = await tokenService.create(SYSTEM_PRINCIPAL, "used");
    await tokenService.create(SYSTEM_PRINCIPAL, "unused");
    const app = makeApp({ tokenService });

    // Authenticating the request is itself the first use of this token.
    const res = await app.request("/tokens", { headers: auth(rawToken) });
    await tokenService.flushLastUsed();

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>[];
    expect(body.map((t) => [t.label, t.lastUsedAt])).toEqual([
      ["used", "2030-01-01T12:00:00.000Z"],
      ["unused", null],
    ]);
  });
});

describe("createTokensRoutes", () => {
  it("returns an OpenAPIHono instance", () => {
    const app = createTokensRoutes(fakeAdminTokenService());
    expect(app).toBeInstanceOf(OpenAPIHono);
  });
});

describe("GET /tokens principal builder", () => {
  it("honors an admin ?accountId= narrowing and still lists", async () => {
    const principals: Principal[] = [];
    const inner = fakeAdminTokenService();
    const app = makeApp({
      tokenService: {
        ...inner,
        async list(principal: Principal) {
          principals.push(principal);
          return inner.list(principal);
        },
      },
    });
    const res = await app.request("/tokens?accountId=acct-1", {
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(principals[0].agentId).toBeNull();
    expect(principals[0].accountId).toBe("acct-1");
  });
});

// ─── Request body handling (real service, in-memory store) ────────────────────

/** The real service over an in-memory store, with an admin token accepted. */
function makeStoredApp() {
  const { prisma, rows } = fakeTokenPrisma([
    { label: "old-label", agentId: "agent-1" },
  ]);
  const service = new TaskTokenService(prisma);
  service.validate = async (raw) =>
    raw === ADMIN_TOKEN ? { id: "tok-admin", agentId: null } : null;
  return { app: makeApp({ tokenService: service }), rows };
}

const JSON_HEADER = { "content-type": "application/json" };

const BAD_BODIES = [
  "{not json",
  "[]",
  "null",
  '"text"',
  "5",
  '{"agentId":null}',
  '{"agentId":5}',
  '{"agentId":""}',
  '{"agentId":"  "}',
  '{"label":5}',
  '{"label":null}',
  '{"readOnly":"true"}',
];

function send(
  app: ReturnType<typeof makeApp>,
  method: "POST" | "PATCH",
  body: string,
  headers: Record<string, string> = JSON_HEADER,
) {
  return app.request(method === "POST" ? "/tokens" : "/tokens/tok-1", {
    method,
    headers: { ...auth(), ...headers },
    // A byte body keeps fetch from adding its own content type.
    body: new TextEncoder().encode(body),
  });
}

describe("token request bodies", () => {
  it("label-only update keeps agentId", async () => {
    const { app, rows } = makeStoredApp();
    const res = await send(app, "PATCH", '{"label":"new-label"}');
    expect(res.status).toBe(200);
    expect(rows[0]).toMatchObject({ label: "new-label", agentId: "agent-1" });
  });

  it("agentId-only update keeps label", async () => {
    const { app, rows } = makeStoredApp();
    const res = await send(app, "PATCH", '{"agentId":"agent-2"}');
    expect(res.status).toBe(200);
    expect(rows[0]).toMatchObject({ label: "old-label", agentId: "agent-2" });
  });

  for (const method of ["POST", "PATCH"] as const) {
    for (const body of BAD_BODIES) {
      it(`${method} ${body} returns 400 and writes nothing`, async () => {
        const { app, rows } = makeStoredApp();
        const before = structuredClone(rows);
        const res = await send(app, method, body);
        expect(res.status).toBe(400);
        const json = (await res.json()) as Record<string, unknown>;
        expect(Object.keys(json)).toEqual(["error"]);
        expect(typeof json.error).toBe("string");
        expect(rows).toEqual(before);
      });
    }

    for (const body of ["{not json", '{"label":"new-label"}']) {
      it(`${method} ${body} without a content type writes nothing`, async () => {
        const { app, rows } = makeStoredApp();
        const before = structuredClone(rows);
        const res = await send(app, method, body, {});
        expect(res.status).toBe(415);
        expect(rows).toEqual(before);
      });
    }
  }
});

describe("token requests with an empty body", () => {
  it("POST creates an unlabeled admin token", async () => {
    const { app, rows } = makeStoredApp();
    const res = await app.request("/tokens", {
      method: "POST",
      headers: auth(),
    });
    expect(res.status).toBe(201);
    expect(rows[1]).toMatchObject({ label: null, agentId: null });
  });

  it("PATCH changes nothing", async () => {
    const { app, rows } = makeStoredApp();
    const res = await app.request("/tokens/tok-1", {
      method: "PATCH",
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(rows[0]).toMatchObject({ label: "old-label", agentId: "agent-1" });
  });
});
