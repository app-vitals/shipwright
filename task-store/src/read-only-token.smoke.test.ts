/**
 * task-store/src/read-only-token.smoke.test.ts
 *
 * Smoke tests for the read-only token scope. Runs in-process via
 * app.request() — no real DB; services are in-memory fakes.
 *
 * Covers:
 *   - a read-only token can GET tasks, PRs and sessions
 *   - a read-only token gets 403 on POST/PATCH/DELETE across tasks, PRs,
 *     sessions and tokens (the write is never reached)
 *   - writable tokens (admin and agent) keep their behavior, including a
 *     token record that predates the column (readOnly undefined)
 *   - POST /tokens accepts `readOnly` and passes it to TokenService.create
 *   - a read-only token gets 403 on every /tokens route, reads included
 *   - GET /whoami returns only the caller's own readOnly and agentId
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import { scopeOne } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKENS: Record<
  string,
  { id: string; agentId: string | null; readOnly?: boolean }
> = {
  "ro-admin": { id: "t-ro-admin", agentId: null, readOnly: true },
  "ro-agent": { id: "t-ro-agent", agentId: "agent-1", readOnly: true },
  "rw-admin": { id: "t-rw-admin", agentId: null, readOnly: false },
  // Minted before the readOnly column existed: the field is absent.
  "legacy-admin": { id: "t-legacy", agentId: null },
};

interface CreateCall {
  label?: string;
  agentId?: string;
  readOnly?: boolean;
}

function fakeTokenService(calls: CreateCall[] = []): TokenServiceLike {
  return {
    async create(_principal, label, agentId, readOnly) {
      calls.push({ label, agentId, readOnly });
      return {
        token: {
          id: "new",
          token: "hash",
          label: label ?? null,
          agentId: agentId ?? null,
          readOnly: readOnly ?? false,
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw) {
      return TOKENS[raw] ?? null;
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

function fakeTaskService(): TaskServiceLike {
  return {
    async list() {
      return { tasks: [], total: 0, limit: 50 };
    },
    async get() {
      return null;
    },
    async create(principal: Principal, data: unknown) {
      data = scopeOne(principal, data);
      return data as never;
    },
    async update(_id: string, data: unknown) {
      return data as never;
    },
    async remove() {
      return;
    },
  } as unknown as TaskServiceLike;
}

function fakeSessionService(): SessionServiceLike {
  return {
    async list() {
      return { sessions: [], total: 0, limit: 50 };
    },
    async get() {
      return null;
    },
  } as unknown as SessionServiceLike;
}

function makeApp(calls: CreateCall[] = []) {
  return createTaskStoreApp({
    taskService: fakeTaskService(),
    tokenService: fakeTokenService(calls),
    sessionService: fakeSessionService(),
    scopeResolver: async () => ({ repos: ["org/repo"], accountId: null }),
  });
}

function req(
  app: ReturnType<typeof makeApp>,
  method: string,
  path: string,
  token: string,
) {
  return app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: method === "GET" ? undefined : JSON.stringify({}),
  });
}

const WRITE_ROUTES: [string, string][] = [
  ["POST", "/tasks"],
  ["POST", "/tasks/bulk"],
  ["PATCH", "/tasks/t1"],
  ["DELETE", "/tasks/t1"],
  ["POST", "/prs/claim"],
  ["PATCH", "/prs/p1"],
  ["POST", "/prs/p1/complete"],
  ["POST", "/sessions/s1/plan"],
  ["PATCH", "/sessions/s1"],
  ["POST", "/tokens"],
  ["PATCH", "/tokens/x"],
  ["DELETE", "/tokens/x"],
];

describe("read-only token scope (smoke)", () => {
  for (const token of ["ro-admin", "ro-agent"]) {
    describe(token, () => {
      for (const path of ["/tasks", "/prs", "/sessions"]) {
        it(`GET ${path} succeeds`, async () => {
          const res = await req(makeApp(), "GET", path, token);
          expect(res.status).toBe(200);
        });
      }

      for (const [method, path] of WRITE_ROUTES) {
        it(`${method} ${path} -> 403`, async () => {
          const res = await req(makeApp(), method, path, token);
          expect(res.status).toBe(403);
          const body = (await res.json()) as { error: string };
          expect(body.error).toContain("read-only");
        });
      }
    });
  }

  it("still returns 401 for an unknown token", async () => {
    const res = await req(makeApp(), "GET", "/tasks", "nope");
    expect(res.status).toBe(401);
  });

  for (const token of ["rw-admin", "legacy-admin"]) {
    it(`${token} is not blocked on writes`, async () => {
      const app = makeApp();
      const post = await req(app, "POST", "/tokens", token);
      expect(post.status).toBe(201);
      const del = await req(app, "DELETE", "/tasks/t1", token);
      expect(del.status).not.toBe(403);
    });
  }

  it("POST /tokens accepts readOnly and passes it to create", async () => {
    const calls: CreateCall[] = [];
    const app = makeApp(calls);
    const res = await app.request("/tokens", {
      method: "POST",
      headers: {
        Authorization: "Bearer rw-admin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "viewer", readOnly: true }),
    });
    expect(res.status).toBe(201);
    expect(calls).toEqual([
      { label: "viewer", agentId: undefined, readOnly: true },
    ]);
    const body = (await res.json()) as { readOnly: boolean };
    expect(body.readOnly).toBe(true);
  });

  it("POST /tokens without readOnly creates a writable token", async () => {
    const calls: CreateCall[] = [];
    const res = await makeApp(calls).request("/tokens", {
      method: "POST",
      headers: {
        Authorization: "Bearer rw-admin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "x" }),
    });
    expect(res.status).toBe(201);
    expect(calls[0]?.readOnly).toBeUndefined();
  });
});

describe("token routes and read-only tokens", () => {
  const TOKEN_REQUESTS: [string, string][] = [
    ["GET", "/tokens"],
    ["HEAD", "/tokens"],
    ["OPTIONS", "/tokens"],
    ["GET", "/tokens/x"],
    ["POST", "/tokens"],
    ["PATCH", "/tokens/x"],
    ["DELETE", "/tokens/x"],
  ];

  for (const token of ["ro-admin", "ro-agent"]) {
    for (const [method, path] of TOKEN_REQUESTS) {
      it(`${token}: ${method} ${path} is 403`, async () => {
        const res = await makeApp().request(path, {
          method,
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(403);
      });
    }
  }

  it("a writable admin token can still list tokens", async () => {
    for (const token of ["rw-admin", "legacy-admin"]) {
      expect((await req(makeApp(), "GET", "/tokens", token)).status).toBe(200);
    }
  });
});

describe("GET /whoami", () => {
  const CASES: [string, { readOnly: boolean; agentId: string | null }][] = [
    ["ro-admin", { readOnly: true, agentId: null }],
    ["ro-agent", { readOnly: true, agentId: "agent-1" }],
    ["rw-admin", { readOnly: false, agentId: null }],
    ["legacy-admin", { readOnly: false, agentId: null }],
  ];

  for (const [token, expected] of CASES) {
    it(`${token}: returns only its own readOnly and agentId`, async () => {
      const res = await req(makeApp(), "GET", "/whoami", token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(expected);
    });
  }

  it("rejects a request with no token or an unknown token", async () => {
    expect((await makeApp().request("/whoami")).status).toBe(401);
    expect((await req(makeApp(), "GET", "/whoami", "nope")).status).toBe(401);
  });
});
