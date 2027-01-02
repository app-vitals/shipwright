/**
 * metrics/src/api.auth-gate.integration.test.ts
 * Integration tests for SW-2.3: owner-gate optional, bearer auth, and
 * toolbar/nav assertions.
 *
 * Uses app.request() — no real server, no PostHog network calls.
 */

import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { createMetricsApp, type MetricsDeps } from "./api.ts";
import type { AccountsClient } from "./lib/accounts-client.ts";
import { parseApiKeys } from "./lib/api-auth.ts";
import {
  makeAccountsClientMock,
  makeConsoleSessionsFake,
} from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import type { HogQLResult } from "./types.ts";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const ADMIN_KEY = "sk_admin_gate_test";
const SCOPED_KEY = "sk_scoped_gate_test";
const apiKeys = parseApiKeys(
  `admin:${ADMIN_KEY}:*,agent:${SCOPED_KEY}:client-xyz`,
);
const TEST_SESSION_SECRET = "test-session-secret-32-bytes-min";

/** No-op AccountsClient — lookupPrincipal resolves null, lists are empty */
const noopAccountsClient = makeAccountsClientMock(async () => []);

const summaryColumns = [
  "tasks_completed",
  "tasks_blocked",
  "avg_cycle_time_hours",
  "avg_estimated_hours",
  "ci_gates_total",
  "ci_first_pass",
  "avg_fix_attempts",
  "simplify_total",
  "simplify_total_fixes",
  "simplify_total_dry",
  "simplify_total_dead_code",
  "simplify_total_naming",
  "simplify_total_complexity",
  "simplify_total_consistency",
  "clean_first_review_total",
  "clean_first_review_clean",
  "complexity_1",
  "complexity_2",
  "complexity_3",
  "complexity_4",
  "complexity_5",
];

function makeResult(columns: string[], rows: unknown[][]): HogQLResult {
  return {
    columns,
    results: rows,
    types: [],
    hasMore: false,
    limit: 100,
  };
}

const mockSummaryResult = makeResult(summaryColumns, [
  [10, 2, 2.5, 3.0, 8, 6, 0.5, 4, 12, 4, 3, 2, 2, 1, 5, 4, 2, 3, 4, 1, 0],
]);

const emptyResult: HogQLResult = { columns: [], results: [], types: [] };

/** Minimal MetricsProvider that returns mockSummaryResult for summary and empty for the rest. */
function makeMockProvider(): MetricsProvider {
  return {
    query: async (q) => {
      if (q.kind === "summary") return mockSummaryResult;
      return emptyResult;
    },
  };
}

function authHeader(key: string): { Authorization: string } {
  return { Authorization: `Bearer ${key}` };
}

function makeAccountsClientStub(
  role: "OWNER" | "MEMBER" | "AGENT",
): AccountsClient {
  const notImpl = async (): Promise<never> => {
    throw new Error("not implemented");
  };
  return {
    // Session callers resolve their account through the platform lookup.
    lookupPrincipal: async (id: string) => ({
      id,
      accountId: "acc-1",
      role: role === "OWNER" ? ("owner" as const) : ("member" as const),
    }),
    listAccounts: async () => [{ id: "acc-1", name: "Acme" }],
    listAgents: async () => [],
    createUser: notImpl,
    updateUser: notImpl,
    listClients: async () => [],
    getClient: notImpl,
    createClient: notImpl,
    updateClient: notImpl,
    deleteClient: notImpl,
    listEngagements: async () => [],
    getEngagement: notImpl,
    createEngagement: notImpl,
    updateEngagement: notImpl,
    deleteEngagement: notImpl,
    listOAuthConnections: async () => [],
    getOAuthConnection: async () => null,
    deleteOAuthConnection: notImpl,
    getOAuthToken: notImpl,
    listConnections: async () => [],
    getConnectionToken: notImpl,
    getAgentEnv: notImpl,
    upsertAgentEnv: notImpl,
    patchAgentEnv: notImpl,
    getAgentConfigBundle: notImpl,
    listAgentEnvs: async () => [],
    createAgentToken: notImpl,
    getTeam: async () => null,
    listTeams: async () => [],
    listEnabledCronJobs: async () => [],
    listAgentCronJobs: async () => [],
    createAgentCronJob: notImpl,
    deleteAgentCronJob: notImpl,
    setAgentCronJobEnabled: notImpl,
    reconcileSystemCrons: async () => ({ created: 0, updated: 0, deleted: 0 }),
    validateAgentToken: async () => null,
  };
}

async function makeSessionCookie(
  secret: string = TEST_SESSION_SECRET,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const payload = {
    ...extra,
    userId: "user-123",
    email: "test@example.com",
    name: "Test User",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  return sign(payload, secret, "HS256");
}

// ─── owner gate — off by default ─────────────────────────────────────────────

describe("owner gate — off by default", () => {
  test("MEMBER session → 200 on /metrics/summary when requireOwnerRole unset (default off)", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
    };
    const app = createMetricsApp(
      apiKeys,
      makeAccountsClientStub("MEMBER"),
      deps,
    );

    const res = await app.request("/metrics/summary", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
  });

  test("AGENT session → 200 on /metrics/summary when requireOwnerRole unset (default off)", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
    };
    const app = createMetricsApp(
      apiKeys,
      makeAccountsClientStub("AGENT"),
      deps,
    );

    const res = await app.request("/metrics/summary", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
  });

  test("OWNER session → 200 on /metrics/summary when requireOwnerRole unset (default off)", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
    };
    const app = createMetricsApp(
      apiKeys,
      makeAccountsClientStub("OWNER"),
      deps,
    );

    const res = await app.request("/metrics/summary", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
  });

  test("dashboard serves with noopAccountsClient when requireOwnerRole unset", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/dashboard", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
  });
});

describe("dashboard chart.js asset — session gated", () => {
  const deps = (): MetricsDeps => ({
    provider: makeMockProvider(),
    sessionSecret: TEST_SESSION_SECRET,
    consoleSessions: makeConsoleSessionsFake(),
  });

  test("with a session → 200 JavaScript with a one-day cache", async () => {
    const cookie = await makeSessionCookie();
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps());
    const res = await app.request("/dashboard/chart.js", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/javascript");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(await res.text()).toContain("Chart.js v4.6.4");
  });

  test("without a session → not served", async () => {
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps());
    const res = await app.request("/dashboard/chart.js", {
      redirect: "manual",
    });
    expect([302, 401]).toContain(res.status);
  });
});

// ─── owner gate — on when requireOwnerRole: true ──────────────────────────────

describe("owner gate — on when requireOwnerRole: true", () => {
  test("MEMBER session → 401 on /metrics/summary when requireOwnerRole: true", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
      requireOwnerRole: true,
    };
    const app = createMetricsApp(
      apiKeys,
      makeAccountsClientStub("MEMBER"),
      deps,
    );

    const res = await app.request("/metrics/summary", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBeTruthy();
  });

  test("OWNER session → 200 on /metrics/summary when requireOwnerRole: true", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
      requireOwnerRole: true,
    };
    const app = createMetricsApp(
      apiKeys,
      makeAccountsClientStub("OWNER"),
      deps,
    );

    const res = await app.request("/metrics/summary", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
  });
});

describe("owner gate — principals without the owner role", () => {
  async function request(
    path: string,
    accounts: AccountsClient,
  ): Promise<Response> {
    const cookie = await makeSessionCookie();
    const app = createMetricsApp(apiKeys, accounts, {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
      requireOwnerRole: true,
    });
    return app.request(path, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
  }

  const roleless: AccountsClient = {
    ...makeAccountsClientStub("MEMBER"),
    lookupPrincipal: async (id: string) => ({ id, role: null }),
  };

  test("unknown user → 401 on /metrics/summary", async () => {
    const res = await request("/metrics/summary", noopAccountsClient);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Forbidden" });
  });

  test("principal with no role → 401 on /metrics/summary", async () => {
    const res = await request("/metrics/summary", roleless);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Forbidden" });
  });

  test("principal with no role → 403 on /dashboard", async () => {
    const res = await request("/dashboard", roleless);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("/admin/settings");
  });
});

// ─── bearer auth ─────────────────────────────────────────────────────────────

describe("bearer auth on /metrics/summary", () => {
  async function summaryStatus(headers?: {
    Authorization: string;
  }): Promise<number> {
    const app = createMetricsApp(apiKeys, noopAccountsClient, {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
    });
    const res = await app.request("/metrics/summary", { headers });
    return res.status;
  }

  test("admin API key → 200", async () => {
    expect(await summaryStatus(authHeader(ADMIN_KEY))).toBe(200);
  });

  test("no auth → 401", async () => {
    expect(await summaryStatus()).toBe(401);
  });

  test("unknown token → 401", async () => {
    expect(await summaryStatus(authHeader("wrong_token_value"))).toBe(401);
  });
});

// ─── dashboard HTML — no dead nav links ──────────────────────────────────────

describe("dashboard HTML — no dead nav links", () => {
  test("rendered HTML has no Cal/Time/Billing links", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/dashboard", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).not.toContain("calendar");
    expect(html.toLowerCase()).not.toContain("/cal");
    expect(html.toLowerCase()).not.toContain("/billing");
    expect(html.toLowerCase()).not.toContain("/time");
  });

  test("rendered HTML has no platform-specific links (/cal, /time, /billing)", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/dashboard", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toMatch(/href=["'][^"']*\/cal["']/);
    expect(html).not.toMatch(/href=["'][^"']*\/time["']/);
    expect(html).not.toMatch(/href=["'][^"']*\/billing["']/);
  });
});

// ─── Settings nav link visibility ─────────────────────────────────────────────

describe("dashboard Settings nav link", () => {
  async function dashboardHtml(
    accounts: AccountsClient,
    extra: Record<string, unknown> = {},
    requireOwnerRole = false,
  ): Promise<{ status: number; html: string }> {
    const cookie = await makeSessionCookie(TEST_SESSION_SECRET, extra);
    const app = createMetricsApp(apiKeys, accounts, {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      consoleSessions: makeConsoleSessionsFake(),
      requireOwnerRole,
    });
    const res = await app.request("/dashboard", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    return { status: res.status, html: await res.text() };
  }

  test("admin (isAdmin JWT claim, MEMBER role) sees Settings", async () => {
    const { html } = await dashboardHtml(makeAccountsClientStub("MEMBER"), {
      isAdmin: true,
    });
    expect(html).toContain("/admin/settings");
  });

  test("OWNER sees Settings", async () => {
    const { html } = await dashboardHtml(makeAccountsClientStub("OWNER"));
    expect(html).toContain("/admin/settings");
  });

  test("plain MEMBER does not see Settings", async () => {
    const { status, html } = await dashboardHtml(
      makeAccountsClientStub("MEMBER"),
    );
    expect(status).toBe(200);
    expect(html).not.toContain("/admin/settings");
  });

  test("non-owner 403 page does not render Settings", async () => {
    const { status, html } = await dashboardHtml(
      makeAccountsClientStub("MEMBER"),
      {},
      true,
    );
    expect(status).toBe(403);
    expect(html).not.toContain("/admin/settings");
  });

  test("OWNER with owner gate on is admitted and sees Settings", async () => {
    const { status, html } = await dashboardHtml(
      makeAccountsClientStub("OWNER"),
      {},
      true,
    );
    expect(status).toBe(200);
    expect(html).toContain("/admin/settings");
  });

  test("failed role lookup hides Settings without failing the page", async () => {
    const failing: AccountsClient = {
      ...makeAccountsClientStub("OWNER"),
      lookupPrincipal: async () => {
        throw new Error("accounts down");
      },
    };
    const { status, html } = await dashboardHtml(failing);
    expect(status).toBe(200);
    expect(html).not.toContain("/admin/settings");
  });

  test("null principal (gate off) hides Settings without failing the page", async () => {
    const unknown: AccountsClient = {
      ...makeAccountsClientStub("OWNER"),
      lookupPrincipal: async () => null,
    };
    const { status, html } = await dashboardHtml(unknown);
    expect(status).toBe(200);
    expect(html).not.toContain("/admin/settings");
  });

  test("failed role lookup with owner gate on propagates as an error", async () => {
    const failing: AccountsClient = {
      ...makeAccountsClientStub("OWNER"),
      lookupPrincipal: async () => {
        throw new Error("accounts down");
      },
    };
    const { status } = await dashboardHtml(failing, {}, true);
    expect(status).toBe(500);
  });

  test("null principal with owner gate on is an error, like a missing user", async () => {
    const unknown: AccountsClient = {
      ...makeAccountsClientStub("OWNER"),
      lookupPrincipal: async () => null,
    };
    const { status } = await dashboardHtml(unknown, {}, true);
    expect(status).toBe(500);
  });
});
