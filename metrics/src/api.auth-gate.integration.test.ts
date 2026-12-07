/**
 * metrics/src/api.auth-gate.integration.test.ts
 * Integration tests for SW-2.3: owner-gate optional, METRICS_DASHBOARD_TOKEN gate,
 * and toolbar/nav assertions.
 *
 * Uses app.request() — no real server, no PostHog network calls.
 */

import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { createMetricsApp, type MetricsDeps } from "./api.ts";
import type { AccountsClient } from "./lib/accounts-client.ts";
import { parseApiKeys } from "./lib/api-auth.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import type { HogQLResult } from "./types.ts";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const ADMIN_KEY = "sk_admin_gate_test";
const SCOPED_KEY = "sk_scoped_gate_test";
const DASHBOARD_TOKEN = "dt_my_secret_dashboard_token";
const apiKeys = parseApiKeys(
  `admin:${ADMIN_KEY}:*,agent:${SCOPED_KEY}:client-xyz`,
);
const TEST_SESSION_SECRET = "test-session-secret-32-bytes-min";

/** No-op AccountsClient — lookupPrincipal resolves null, lists are empty */
const noopAccountsClient = makeAccountsClientMock(async () => []);

const summaryColumns = [
  "tasks_completed",
  "tasks_blocked",
  "avg_actual_hours",
  "avg_estimated_hours",
  "avg_retries",
  "avg_files_changed",
  "ci_gates_total",
  "ci_first_pass",
  "avg_fix_attempts",
  "simplify_total",
  "simplify_total_fixes",
  "simplify_avg_dry",
  "simplify_avg_dead_code",
  "simplify_avg_naming",
  "simplify_avg_complexity",
  "simplify_avg_consistency",
  "reviews_total",
  "reviews_ship_it",
  "complexity_1",
  "complexity_2",
  "complexity_3",
  "complexity_4",
  "complexity_5",
  "avg_fix_cascade_depth",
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
  [
    10, 2, 2.5, 3.0, 1.2, 5.0, 8, 6, 0.5, 4, 12, 3.1, 2.0, 1.5, 0.8, 1.0, 5, 4,
    2, 3, 4, 1, 0, 1.5,
  ],
]);

const emptyResult: HogQLResult = { columns: [], results: [], types: [] };

/** Minimal MetricsProvider that returns mockSummaryResult for summary/summaryCycleTime and empty for the rest. */
function makeMockProvider(): MetricsProvider {
  return {
    query: async (q) => {
      if (q.kind === "summary" || q.kind === "summaryCycleTime")
        return mockSummaryResult;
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
    expect(await res.text()).toContain("Chart.js v4.6.3");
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

// ─── METRICS_DASHBOARD_TOKEN gate ────────────────────────────────────────────

describe("METRICS_DASHBOARD_TOKEN gate", () => {
  test("with dashboardToken unset → existing admin bearer token → 200", async () => {
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/metrics/summary", {
      headers: authHeader(ADMIN_KEY),
    });

    expect(res.status).toBe(200);
  });

  test("with dashboardToken set → correct token → 200 on /metrics/summary", async () => {
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      dashboardToken: DASHBOARD_TOKEN,
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/metrics/summary", {
      headers: authHeader(DASHBOARD_TOKEN),
    });

    expect(res.status).toBe(200);
  });

  test("with dashboardToken set → no auth → 401 on /metrics/summary", async () => {
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      dashboardToken: DASHBOARD_TOKEN,
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/metrics/summary");

    expect(res.status).toBe(401);
  });

  test("with dashboardToken set → wrong token → 401 on /metrics/summary", async () => {
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
      dashboardToken: DASHBOARD_TOKEN,
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/metrics/summary", {
      headers: authHeader("wrong_token_value"),
    });

    expect(res.status).toBe(401);
  });
});

// ─── /metrics/cost-efficiency — private app registration ─────────────────────

describe("/metrics/cost-efficiency — private app registration", () => {
  test("valid session cookie → 200 on /metrics/cost-efficiency", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
    };
    const app = createMetricsApp(
      apiKeys,
      makeAccountsClientStub("MEMBER"),
      deps,
    );

    const res = await app.request("/metrics/cost-efficiency", {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
  });

  test("no auth → 401 on /metrics/cost-efficiency", async () => {
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/metrics/cost-efficiency");

    expect(res.status).toBe(401);
  });

  test("valid bearer token → 200 on /metrics/cost-efficiency", async () => {
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
    };
    const app = createMetricsApp(apiKeys, noopAccountsClient, deps);

    const res = await app.request("/metrics/cost-efficiency", {
      headers: authHeader(ADMIN_KEY),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toBeTruthy();
  });
});

// ─── dashboard HTML — no dead nav links ──────────────────────────────────────

describe("dashboard HTML — no dead nav links", () => {
  test("rendered HTML has no Cal/Time/Billing links", async () => {
    const cookie = await makeSessionCookie();
    const deps: MetricsDeps = {
      provider: makeMockProvider(),
      sessionSecret: TEST_SESSION_SECRET,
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
