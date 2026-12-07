/**
 * metrics/src/route-auth-sweep.smoke.test.ts
 *
 * Every route of the authenticated metrics app must reject an unauthenticated
 * request, or be on the explicit public list with a reason. The public metrics
 * app is public by design: every route it serves is declared, so a route added
 * to it without a declaration fails too.
 */

import { describe, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import { parseApiKeys } from "./lib/api-auth.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";

/** A provider that fails the test if an unauthenticated request reaches it. */
const unreachableProvider: MetricsProvider = {
  query: async () => {
    throw new Error("provider must not be reached unauthenticated");
  },
};

const PUBLIC_ROUTES: PublicRoute[] = [
  { method: "GET", path: "/health", reason: "liveness probe" },
];

const PUBLIC_REASON = "public metrics surface, repo-scoped and read-only";

// The public app serves only these routes, all unauthenticated on purpose.
const PUBLIC_APP_ROUTES: PublicRoute[] = [
  ...[
    "/public/metrics/summary",
    "/public/metrics/trends",
    "/public/metrics/features",
    "/public/metrics/queue",
    "/public/metrics/cost-efficiency",
    "/public/metrics/merged-prs",
  ].map((path) => ({ method: "GET", path, reason: PUBLIC_REASON })),
  {
    method: "GET",
    path: "/public/metrics/tokens",
    reason: "token usage is hidden; always answers 404",
  },
  ...["/public/dashboard", "/public/dashboard/"].map((path) => ({
    method: "GET",
    path,
    reason: "read-only public dashboard",
  })),
  ...[
    "/public/dashboard/styles.css",
    "/public/dashboard/app.js",
    "/public/dashboard/chart.js",
  ].map((path) => ({
    method: "GET",
    path,
    reason: "public dashboard static asset",
  })),
];

function makeMetricsApp() {
  return createMetricsApp(
    parseApiKeys("admin:sk_sweep_key:*"),
    makeAccountsClientMock(async () => []),
    {
      provider: unreachableProvider,
      sessionSecret: "sweep-session-secret-32-bytes-min",
    },
  );
}

describe("metrics route authentication sweep", () => {
  it("authenticated app: no route answers unauthenticated requests unless declared public", async () => {
    await assertRoutesAuthenticated(makeMetricsApp(), {
      publicRoutes: PUBLIC_ROUTES,
      loginPath: "/admin/login",
    });
  });

  it("public app: every route is declared public on purpose", async () => {
    await assertRoutesAuthenticated(
      createPublicMetricsApp(unreachableProvider),
      { publicRoutes: PUBLIC_APP_ROUTES },
    );
  });
});
