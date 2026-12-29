/**
 * admin/src/coding/agents-api-coding.smoke.test.ts
 * Smoke tests for the coding extension's admin API routes (agents-api-coding.ts):
 * work-queue snapshots and phase-methodology overrides. Relocated from
 * agents-api.smoke.test.ts (AEP-3.2).
 *
 * Uses app.request() — no real server, no real DB.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createToolsTokenGuard } from "@app-vitals/agent-admin/auth";
import type { Prisma } from "@app-vitals/agent-admin/prisma/client/client.ts";
import type { AgentTokenService } from "@app-vitals/agent-admin/services";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import {
  type CodingAdminApiDeps,
  createCodingAdminApiApp,
} from "./agents-api-coding.ts";
import {
  CODING_RUNTIME_TOKEN_POLICY,
  CODING_TOOLS_TOKEN_POLICY,
} from "./coding-admin-extension.ts";

// ─── Constants ────────────────────────────────────────────────────────────────

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const AGENT_ID = "agent-test-123";
const PHASE_METHODOLOGY_ID = "phase-methodology-test-ghi";
const WORK_QUEUE_SNAPSHOT_ID = "wqs-test-222";

// ─── JWT helper ───────────────────────────────────────────────────────────────

async function makeSessionCookie(secret = SESSION_SECRET): Promise<string> {
  return sign(
    {
      isAdmin: true,
      userId: "user-123",
      email: "admin@example.com",
      name: "Admin User",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    secret,
    "HS256",
  );
}

// ─── In-memory AgentWorkQueueService double ───────────────────────────────────
//
// Real upsert semantics (one row per agentId, overwritten on repeat push) via
// a plain Map — no mock.module, no global overrides. A fresh instance per
// makeMockDeps() call keeps tests isolated from each other.

interface MockWorkQueueSnapshot {
  id: string;
  agentId: string;
  computedAt: Date;
  items: Prisma.JsonValue;
  createdAt: Date;
}

function makeInMemoryWorkQueueService(): CodingAdminApiDeps["agentWorkQueueService"] {
  const rows = new Map<string, MockWorkQueueSnapshot>();
  return {
    push: async (agentId, input) => {
      const existing = rows.get(agentId);
      const row: MockWorkQueueSnapshot = {
        id: existing?.id ?? WORK_QUEUE_SNAPSHOT_ID,
        agentId,
        computedAt: input.computedAt,
        items: input.items as Prisma.JsonValue,
        createdAt: existing?.createdAt ?? new Date("2024-01-01"),
      };
      rows.set(agentId, row);
      return row;
    },
    get: async (agentId) => rows.get(agentId) ?? null,
  };
}

function makeMockDeps(): CodingAdminApiDeps {
  return {
    agentService: {
      exists: async (id: string) => id === AGENT_ID,
      getSummary: async () => null,
    },
    agentPhaseMethodologyService: {
      remove: async () => {},
      listAll: async () => [
        {
          id: PHASE_METHODOLOGY_ID,
          agentId: AGENT_ID,
          phase: "review",
          subagentType: "shipwright:code-reviewer",
          rowSource: "custom",
          enabled: true,
          updatedAt: new Date("2024-01-01"),
        },
      ],
      upsert: async (agentId: string, phase: string, subagentType) => ({
        id: PHASE_METHODOLOGY_ID,
        agentId,
        phase,
        subagentType,
        rowSource: "custom",
        enabled: true,
        updatedAt: new Date("2024-01-01"),
      }),
    },
    agentWorkQueueService: makeInMemoryWorkQueueService(),
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    sessionSecret: SESSION_SECRET,
  };
}

// ─── Work queue snapshot routes ────────────────────────────────────────────────

describe("admin API — work queue snapshot", () => {
  let cookie: string;

  const VALID_SNAPSHOT_BODY = {
    computedAt: "2026-01-01T00:00:00.000Z",
    items: [
      {
        type: "task",
        id: "WLS-2.2",
        title: "Add work queue snapshot endpoints",
        phase: "dev-task",
        age: "2026-01-01T00:00:00.000Z",
      },
      {
        type: "pr",
        id: "acme/x#123",
        phase: "review",
        age: "2025-12-31T00:00:00.000Z",
      },
    ],
  };

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("POST /agents/:id/work-queue pushes a snapshot (200)", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify(VALID_SNAPSHOT_BODY),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.snapshot.agentId).toBe(AGENT_ID);
    expect(body.snapshot.computedAt).toBe(VALID_SNAPSHOT_BODY.computedAt);
    expect(body.snapshot.items).toEqual(VALID_SNAPSHOT_BODY.items);
  });

  // PDR-4.1: the loop orchestrator emits phase "plan" for autonomous
  // plan-session candidates. The enum must accept it, or enabling the phase
  // 400s the agent's every-tick snapshot POST.
  it('POST /agents/:id/work-queue accepts phase "plan" (200)', async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const body = {
      computedAt: "2026-01-01T00:00:00.000Z",
      items: [
        {
          type: "task",
          id: "PDR-1",
          phase: "plan",
          age: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.snapshot.items).toEqual(body.items);
  });

  it("POST /agents/:id/work-queue round-trips an item's optional repo (not stripped by the schema)", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const body = {
      computedAt: "2026-01-01T00:00:00.000Z",
      items: [
        {
          type: "task",
          id: "ABC-1",
          phase: "dev-task",
          age: "2026-01-01T00:00:00.000Z",
          repo: "org/repo",
        },
      ],
    };
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.snapshot.items).toEqual(body.items);
  });

  it("round-trips an item's priority and effectivePriority through push and get, and accepts items without them", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const body = {
      computedAt: "2026-01-01T00:00:00.000Z",
      items: [
        {
          type: "task",
          id: "ABC-1",
          phase: "dev-task",
          age: "2026-01-01T00:00:00.000Z",
          priority: "low",
          effectivePriority: "medium",
        },
        {
          type: "task",
          id: "ABC-2",
          phase: "dev-task",
          age: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    const headers = {
      "Content-Type": "application/json",
      Cookie: `admin_session=${cookie}`,
    };
    const postRes = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify(body),
      headers,
    });
    expect(postRes.status).toBe(200);
    expect((await postRes.json()).snapshot.items).toEqual(body.items);

    const getRes = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      headers,
    });
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).snapshot.items).toEqual(body.items);
  });

  it("POST /agents/:id/work-queue with an unknown priority value returns 400", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    for (const field of ["priority", "effectivePriority"]) {
      const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
        method: "POST",
        body: JSON.stringify({
          computedAt: "2026-01-01T00:00:00.000Z",
          items: [
            {
              type: "task",
              id: "ABC-1",
              phase: "dev-task",
              age: "2026-01-01T00:00:00.000Z",
              [field]: "urgent",
            },
          ],
        }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      });
      expect(res.status).toBe(400);
    }
  });

  it("POST /agents/:id/work-queue with malformed body (bad phase enum) returns 400", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify({
        computedAt: "2026-01-01T00:00:00.000Z",
        items: [
          {
            type: "task",
            id: "WLS-2.2",
            phase: "not-a-real-phase",
            age: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });

  it("POST /agents/:id/work-queue with missing required fields returns 400", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify({ items: [] }), // missing computedAt
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });

  it("POST /agents/:id/work-queue with non-ISO computedAt returns 400", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify({ computedAt: "not-a-date", items: [] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });

  it("GET /agents/:id/work-queue returns the pushed snapshot (200)", async () => {
    const deps = makeMockDeps();
    const app = createCodingAdminApiApp(deps);

    const postRes = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify(VALID_SNAPSHOT_BODY),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(postRes.status).toBe(200);

    const getRes = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.snapshot.agentId).toBe(AGENT_ID);
    expect(body.snapshot.items).toEqual(VALID_SNAPSHOT_BODY.items);
  });

  it("GET /agents/:id/work-queue returns 404 when no snapshot has been pushed yet", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(404);
  });

  it("unauthenticated POST /agents/:id/work-queue returns 401", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify(VALID_SNAPSHOT_BODY),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(401);
  });

  it("unauthenticated GET /agents/:id/work-queue returns 401", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`);
    expect(res.status).toBe(401);
  });
});

describe("admin API — phase methodology (PMC-1.1)", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("GET /agents/:id/phase-methodology returns list", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/phase-methodology`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.phaseMethodology)).toBe(true);
    expect(body.phaseMethodology).toHaveLength(1);
    expect(body.phaseMethodology[0].phase).toBe("review");
  });

  it("PUT /agents/:id/phase-methodology/:phase upserts a subagentType override (200)", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(
      `/agents/${AGENT_ID}/phase-methodology/review`,
      {
        method: "PUT",
        body: JSON.stringify({ subagentType: "shipwright:code-reviewer" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.phaseMethodology.phase).toBe("review");
    expect(body.phaseMethodology.subagentType).toBe("shipwright:code-reviewer");
  });

  it("PUT /agents/:id/phase-methodology/:phase with subagentType: null clears the override (200)", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(
      `/agents/${AGENT_ID}/phase-methodology/deploy`,
      {
        method: "PUT",
        body: JSON.stringify({ subagentType: null }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.phaseMethodology.subagentType).toBeNull();
  });

  it("PUT /agents/:id/phase-methodology/:phase with an invalid phase returns 400", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(
      `/agents/${AGENT_ID}/phase-methodology/not-a-real-phase`,
      {
        method: "PUT",
        body: JSON.stringify({ subagentType: "claude" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(400);
  });

  async function putSubagentType(phase: string, subagentType: unknown) {
    const app = createCodingAdminApiApp(makeMockDeps());
    return app.request(`/agents/${AGENT_ID}/phase-methodology/${phase}`, {
      method: "PUT",
      body: JSON.stringify({ subagentType }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
  }

  it("PUT phase-methodology/review stores a normalized comma-separated list (200)", async () => {
    const res = await putSubagentType("review", " a , b,a ");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.phaseMethodology.subagentType).toBe("a,b");
  });

  it("PUT phase-methodology rejects a multi-value list on a non-review phase with a 400 {error} body", async () => {
    for (const phase of [
      "dev-task",
      "patch",
      "plan-session",
      "prd",
      "deploy",
    ]) {
      const res = await putSubagentType(phase, "a,b");
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(typeof body.error).toBe("string");
      expect(body.error).toContain("review");
    }
  });

  it("PUT phase-methodology/review rejects empty entries and >5 entries with a 400 {error} body", async () => {
    for (const value of ["a,,b", "a,", ",a", "a, ,b", "a,b,c,d,e,f"]) {
      const res = await putSubagentType("review", value);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(typeof body.error).toBe("string");
    }
  });

  it("PUT phase-methodology/review accepts exactly 5 entries; duplicates collapse before the cap", async () => {
    const five = await putSubagentType("review", "a,b,c,d,e");
    expect(five.status).toBe(200);
    const dup = await putSubagentType("review", "a,b,c,d,e,a");
    expect(dup.status).toBe(200);
    expect((await dup.json()).phaseMethodology.subagentType).toBe("a,b,c,d,e");
  });

  it("PUT phase-methodology single value on a non-review phase is unchanged (200)", async () => {
    const res = await putSubagentType("patch", "solo");
    expect(res.status).toBe(200);
    expect((await res.json()).phaseMethodology.subagentType).toBe("solo");
  });

  it("PUT phase-methodology/review normalizes @model suffixes (200)", async () => {
    const list = await putSubagentType("review", " a , b@opus ");
    expect(list.status).toBe(200);
    expect((await list.json()).phaseMethodology.subagentType).toBe("a,b@opus");
    const single = await putSubagentType("review", "a@haiku");
    expect(single.status).toBe(200);
    expect((await single.json()).phaseMethodology.subagentType).toBe("a@haiku");
  });

  it("PUT phase-methodology/review rejects bad models and type-conflicting duplicates (400)", async () => {
    const model = await putSubagentType("review", "a@gpt");
    expect(model.status).toBe(400);
    expect((await model.json()).error).toContain("haiku, sonnet, opus");
    const dup = await putSubagentType("review", "a,a@opus");
    expect(dup.status).toBe(400);
    expect((await dup.json()).error).toMatch(/\ba\b/);
  });

  it("PUT phase-methodology/review caps at five entries with suffixes", async () => {
    expect(
      (await putSubagentType("review", "a@opus,b,c@haiku,d,e")).status,
    ).toBe(200);
    expect(
      (await putSubagentType("review", "a@opus,b,c@haiku,d,e,f")).status,
    ).toBe(400);
  });

  it("PUT phase-methodology/patch rejects an @model suffix (400)", async () => {
    expect((await putSubagentType("patch", "a@opus")).status).toBe(400);
  });

  it("GET /agents/:id/phase-methodology returns 404 for an unknown agent", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(
      "/agents/unknown-agent-id/phase-methodology",
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect(res.status).toBe(404);
  });

  it("PUT /agents/:id/phase-methodology/:phase returns 404 for an unknown agent", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const res = await app.request(
      "/agents/unknown-agent-id/phase-methodology/review",
      {
        method: "PUT",
        body: JSON.stringify({ subagentType: "claude" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(404);
  });
});

// ADMIN_API_KEY is used by several describe blocks in this file (create,
// reconcile, work queue bearer auth, provision).

// ─── Bearer token auth smoke tests ───────────────────────────────────────────

const VALID_BEARER_TOKEN = "valid-bearer-token-value";

function makeDepsWithTokenValidation(
  validateFn: AgentTokenService["validate"],
): CodingAdminApiDeps {
  return {
    ...makeMockDeps(),
    agentTokenService: {
      ...makeMockDeps().agentTokenService,
      validate: validateFn,
    },
  };
}

describe("admin API — bearer token auth", () => {
  it("POST /agents/:id/work-queue accepts the agent's own bearer token (200)", async () => {
    const deps = makeDepsWithTokenValidation(async () => ({
      agentId: AGENT_ID,
    }));
    const app = createCodingAdminApiApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: JSON.stringify({
        computedAt: "2026-01-01T00:00:00.000Z",
        items: [],
      }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VALID_BEARER_TOKEN}`,
      },
    });
    expect(res.status).toBe(200);
  });
});

// ─── Session follows removed (SFR-1.1) ──────────────────────────────────────────────

async function makeUserCookie(
  email: string,
  { isAdmin = false, secret = SESSION_SECRET } = {},
): Promise<string> {
  return sign(
    {
      isAdmin,
      userId: `user-${email}`,
      email,
      name: email,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    secret,
    "HS256",
  );
}

describe("GET /session-follows (removed)", () => {
  it("404s for an anonymous caller, a user cookie and a bearer token", async () => {
    const app = createCodingAdminApiApp(makeMockDeps());
    const cookie = await makeUserCookie("alice@example.com");
    const variants: Record<string, string>[] = [
      {},
      { Cookie: `admin_session=${cookie}` },
      { Authorization: `Bearer ${VALID_BEARER_TOKEN}` },
    ];
    for (const headers of variants) {
      const res = await app.request("/session-follows", { headers });
      expect(res.status).toBe(404);
    }
  });
});

// ─── Tools-kind token policy (composed like startAdmin) ──────────────────────

describe("admin API — tools-kind token policy", () => {
  const TOOLS_TOKEN = "tools-kind-token";
  const RUNTIME_TOKEN = "runtime-kind-token";
  const validate: AgentTokenService["validate"] = async (raw) =>
    raw === TOOLS_TOKEN
      ? { agentId: AGENT_ID, kind: "tools" }
      : raw === RUNTIME_TOKEN
        ? { agentId: AGENT_ID, kind: "runtime" }
        : null;

  function composedApp() {
    const deps = makeDepsWithTokenValidation(validate);
    const root = new Hono();
    root.use(
      "/agents/*",
      createToolsTokenGuard({
        agentTokenService: { validate },
        extensionRules: CODING_TOOLS_TOKEN_POLICY,
        runtimeRules: CODING_RUNTIME_TOKEN_POLICY,
      }),
    );
    root.route("/", createCodingAdminApiApp(deps));
    return root;
  }

  const bearer = (token: string) => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  });
  const putBody = JSON.stringify({ subagentType: "general-purpose" });
  const queueBody = JSON.stringify({
    computedAt: "2026-01-01T00:00:00.000Z",
    items: [],
  });

  it("tools token: 403 on PUT phase-methodology, 200 on GET", async () => {
    const app = composedApp();
    const put = await app.request(
      `/agents/${AGENT_ID}/phase-methodology/review`,
      { method: "PUT", body: putBody, headers: bearer(TOOLS_TOKEN) },
    );
    expect(put.status).toBe(403);
    const get = await app.request(`/agents/${AGENT_ID}/phase-methodology`, {
      headers: bearer(TOOLS_TOKEN),
    });
    expect(get.status).toBe(200);
  });

  it("tools token: 403 on POST work-queue, 200 on GET work-queue", async () => {
    const app = composedApp();
    const post = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: queueBody,
      headers: bearer(TOOLS_TOKEN),
    });
    expect(post.status).toBe(403);
    // Nothing was stored by the denied POST; seed via the runtime token.
    await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: queueBody,
      headers: bearer(RUNTIME_TOKEN),
    });
    const get = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      headers: bearer(TOOLS_TOKEN),
    });
    expect(get.status).toBe(200);
  });

  it("app's own auth applies the coding policy without the outer guard", async () => {
    // agent-admin >= 1.142.0 denies undeclared /agents/** routes for tools
    // tokens in createAdminAuthMiddleware, so the app must pass its own rules.
    const app = createCodingAdminApiApp(makeDepsWithTokenValidation(validate));
    const get = await app.request(`/agents/${AGENT_ID}/phase-methodology`, {
      headers: bearer(TOOLS_TOKEN),
    });
    expect(get.status).toBe(200);
    const put = await app.request(
      `/agents/${AGENT_ID}/phase-methodology/review`,
      { method: "PUT", body: putBody, headers: bearer(TOOLS_TOKEN) },
    );
    expect(put.status).toBe(403);
  });

  it("runtime token posts the work queue; phase-methodology writes are refused by default", async () => {
    // agent-admin 8.1.0 made `enforce` the default runtime-token mode: an
    // undeclared /agents/** route (PUT phase-methodology is not in
    // CODING_RUNTIME_TOKEN_POLICY) is 403 without setting the env var.
    const app = composedApp();
    const post = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      body: queueBody,
      headers: bearer(RUNTIME_TOKEN),
    });
    expect(post.status).toBe(200);
    const put = await app.request(
      `/agents/${AGENT_ID}/phase-methodology/review`,
      { method: "PUT", body: putBody, headers: bearer(RUNTIME_TOKEN) },
    );
    expect(put.status).toBe(403);
  });

  it("session admin still writes phase-methodology", async () => {
    const app = composedApp();
    const cookie = await makeSessionCookie();
    const put = await app.request(
      `/agents/${AGENT_ID}/phase-methodology/review`,
      {
        method: "PUT",
        body: putBody,
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(put.status).toBe(200);
  });
});

// ─── Runtime-kind token policy in enforce mode (composed like startAdmin) ────

describe("admin API — runtime-kind token policy (enforce)", () => {
  const RUNTIME_TOKEN = "runtime-kind-token";
  const validate: AgentTokenService["validate"] = async (raw) =>
    raw === RUNTIME_TOKEN ? { agentId: AGENT_ID, kind: "runtime" } : null;
  const saved = process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${RUNTIME_TOKEN}`,
  };

  beforeAll(() => {
    process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "enforce";
  });
  afterAll(() => {
    if (saved === undefined)
      delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
    else process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = saved;
  });

  function composedApp() {
    const root = new Hono();
    root.use(
      "/agents/*",
      createToolsTokenGuard({
        agentTokenService: { validate },
        extensionRules: CODING_TOOLS_TOKEN_POLICY,
        runtimeRules: CODING_RUNTIME_TOKEN_POLICY,
      }),
    );
    root.route(
      "/",
      createCodingAdminApiApp(makeDepsWithTokenValidation(validate)),
    );
    return root;
  }

  it("allows the runtime's work-queue POST", async () => {
    const res = await composedApp().request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        computedAt: "2026-01-01T00:00:00.000Z",
        items: [],
      }),
    });
    expect(res.status).toBe(200);
  });

  it("allows the investigate-stuck skill's work-queue GET", async () => {
    const app = composedApp();
    const post = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        computedAt: "2026-01-01T00:00:00.000Z",
        items: [],
      }),
    });
    expect(post.status).toBe(200);
    const res = await app.request(`/agents/${AGENT_ID}/work-queue`, {
      method: "GET",
      headers,
    });
    expect(res.status).toBe(200);
  });

  it("refuses every coding route the runtime does not call", async () => {
    const app = composedApp();
    const calls: [string, string][] = [
      ["GET", `/agents/${AGENT_ID}/phase-methodology`],
      ["PUT", `/agents/${AGENT_ID}/phase-methodology/review`],
      ["DELETE", `/agents/${AGENT_ID}/phase-methodology/review`],
      ["GET", `/agents/${AGENT_ID}/adherence`],
      ["GET", "/agents/all/cron-runs/adherence"],
      ["GET", "/agents/all/cron-runs/adherence-summary"],
      ["GET", "/agents/all/cron-runs/adherence-trend"],
      ["GET", "/agents/all/cron-runs/adherence-skipped"],
      ["GET", "/agents/all/cron-runs/adherence-runs?itemId=T-1"],
      ["GET", "/agents/all/cron-runs/adherence-compare"],
      ["GET", "/agents/all/cron-runs/summary"],
    ];
    for (const [method, path] of calls) {
      const res = await app.request(path, { method, headers });
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
    }
  });

  it("the app's own auth applies the coding rule without the outer guard", async () => {
    const res = await createCodingAdminApiApp(
      makeDepsWithTokenValidation(validate),
    ).request(`/agents/${AGENT_ID}/work-queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        computedAt: "2026-01-01T00:00:00.000Z",
        items: [],
      }),
    });
    expect(res.status).toBe(200);
  });
});
