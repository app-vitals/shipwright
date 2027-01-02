/**
 * Metrics E2E test server — starts the metrics API on a test port.
 * No DB needed — metrics API calls are intercepted by Playwright route mocking;
 * the fixture provider satisfies the required provider seam without live services.
 */

import { createMetricsApp, createPublicMetricsApp } from "../src/api.ts";
import {
  createFixtureTaskStoreProvider,
  FIXTURE_ACCOUNT_ID,
} from "../src/fixtures/task-store-fixtures.ts";
import { startTaskStoreStandIn } from "../src/fixtures/task-store-standin.ts";
import type {
  AdminMetricsClient,
  TokenAggregate,
} from "../src/lib/admin-metrics-client.ts";
import { parseApiKeys } from "../src/lib/api-auth.ts";
import { HttpTaskStoreClient } from "../src/lib/task-store-client.ts";
import {
  makeAccountsClientMock,
  makeConsoleSessionsFake,
} from "../src/lib/test-helpers.ts";
import { TaskStoreProvider } from "../src/providers/task-store-provider.ts";

const port = Number.parseInt(process.env.METRICS_E2E_PORT ?? "3461", 10);
const apiKeys = parseApiKeys("e2e:sk_e2e_test_key:*");
const sessionSecret =
  process.env.SHIPWRIGHT_SESSION_SECRET ?? "e2e-test-session-secret-32b";
// Stands in for the console: every signed session cookie is live.
const consoleSessions = makeConsoleSessionsFake();
// The /metrics/* account middleware resolves non-admin sessions (the e2e
// cookie has no isAdmin claim) through lookupPrincipal; the shared mock's
// default null would 403 every panel. Resolve the e2e user as an account owner.
const noopAccountsClient = {
  ...makeAccountsClientMock(async () => []),
  lookupPrincipal: async (id: string) => ({
    id,
    accountId: FIXTURE_ACCOUNT_ID,
    role: "owner" as const,
  }),
  // Platform-admin sessions (isAdmin claim) get an account picker fed by this.
  listAccounts: async () => [
    { id: "acct_a", name: "Acme" },
    { id: "acct_b", name: "Bolt" },
  ],
};
const app = createMetricsApp(apiKeys, noopAccountsClient, {
  sessionSecret,
  consoleSessions,
  provider: createFixtureTaskStoreProvider(),
});

// Public, unauthenticated /public/* surface (mirrors server.ts's PUBLIC_MODE
// wiring) — scoped to a single repo so dashboard.e2e.ts can exercise the
// Merged PRs by repo panel's "public dashboard shows only the public repo"
// behavior (POM-2.2) against real fixture-computed data, not a route mock.
const publicProvider = createFixtureTaskStoreProvider("org/alpha");
const publicApp = createPublicMetricsApp(publicProvider);
app.route("/", publicApp);

app.get("/health", (c) => c.json({ status: "ok" }, 200));

Bun.serve({ port, fetch: app.fetch });
console.log(`[metrics-e2e] Server running on :${port}`);

// ─── Budget server ───────────────────────────────────────────────────────────
// Second server for the page-load budget check: the real metrics app over the
// real HttpTaskStoreClient, reading from the seeded stand-in (4,000 tasks /
// 11,000 PRs over 90 days) on loopback. The stand-in counts list requests; its
// count is exposed at /__standin/requests (and reset by POST) so a test can
// assert page counts. Never points at a deployed task store.
const budgetPort = Number.parseInt(
  process.env.METRICS_E2E_BUDGET_PORT ?? "3462",
  10,
);
// METRICS_E2E_BUDGET_ANCHOR pins the data set's "now" so the budget spec can
// regenerate the identical data set and derive exact expected page counts.
const standIn = startTaskStoreStandIn({
  anchor: process.env.METRICS_E2E_BUDGET_ANCHOR,
});
const zero: TokenAggregate = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
};
const emptyAdmin: AdminMetricsClient = {
  cronRunTokenStats: async () => ({
    totals: zero,
    byAgent: [],
    byCron: [],
    byModel: [],
    daily: [],
    byCronModel: [],
    byPhase: [],
  }),
};
const budgetApp = createMetricsApp(apiKeys, noopAccountsClient, {
  sessionSecret,
  consoleSessions,
  provider: new TaskStoreProvider(
    new HttpTaskStoreClient(standIn.url, standIn.token),
    emptyAdmin,
  ),
});
budgetApp.get("/health", (c) => c.json({ status: "ok" }, 200));
budgetApp.get("/__standin/requests", (c) => c.json(standIn.requestCounts()));
budgetApp.post("/__standin/reset", (c) => {
  standIn.resetRequestCounts();
  return c.json({ ok: true });
});
Bun.serve({ port: budgetPort, fetch: budgetApp.fetch });
console.log(`[metrics-e2e] Budget server running on :${budgetPort}`);

// ─── Long-table server ───────────────────────────────────────────────────────
// Fixture provider with 32 coverage rows so the e2e can assert table paging.
const longPort = Number.parseInt(
  process.env.METRICS_E2E_LONG_PORT ?? "3463",
  10,
);
const longApp = createMetricsApp(apiKeys, noopAccountsClient, {
  sessionSecret,
  consoleSessions,
  provider: createFixtureTaskStoreProvider(undefined, { longTables: true }),
});
longApp.get("/health", (c) => c.json({ status: "ok" }, 200));
Bun.serve({ port: longPort, fetch: longApp.fetch });
console.log(`[metrics-e2e] Long-table server running on :${longPort}`);

// ─── Quality-tab-on server ───────────────────────────────────────────────────
// Same fixture provider with the Quality tab switch on, alongside the default
// (switch off) server so the existing tab tests keep their meaning.
const qualityPort = Number.parseInt(
  process.env.METRICS_E2E_QUALITY_PORT ?? "3464",
  10,
);
const qualityApp = createMetricsApp(apiKeys, noopAccountsClient, {
  sessionSecret,
  consoleSessions,
  provider: createFixtureTaskStoreProvider(),
  qualityTabEnabled: true,
});
// Public surface with the same switch on: four tiles plus the quality sections.
qualityApp.route(
  "/",
  createPublicMetricsApp(
    createFixtureTaskStoreProvider("org/alpha"),
    "",
    undefined,
    undefined,
    true,
  ),
);
qualityApp.get("/health", (c) => c.json({ status: "ok" }, 200));
Bun.serve({ port: qualityPort, fetch: qualityApp.fetch });
console.log(`[metrics-e2e] Quality-tab server running on :${qualityPort}`);
