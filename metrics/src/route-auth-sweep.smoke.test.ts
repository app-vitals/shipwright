/**
 * metrics/src/route-auth-sweep.smoke.test.ts
 *
 * Every route of the authenticated metrics app must reject an unauthenticated
 * request, or be on the explicit public list with a reason. The public metrics
 * app is public by design: every route it serves is declared, so a route added
 * to it without a declaration fails too.
 */

import { describe, expect, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { Hono } from "hono";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import { parseApiKeys } from "./lib/api-auth.ts";
import { enumerateRoutes } from "./lib/api-utils.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import { EXPORT_GROUPS, QUALITY_EXPORT_GROUPS } from "./metrics-provider.ts";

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
    "/public/metrics/merged-prs",
  ].map((path) => ({ method: "GET", path, reason: PUBLIC_REASON })),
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

/**
 * Routes under /metrics/* that may be registered outside registerWithAuthz,
 * each with the reason. The CSV exports are plain streaming routes (no
 * OpenAPI schema) gated by the session-only export guard on top of combined
 * auth and account scope; the sweep below still checks they apply both.
 */
const UNDECLARED_METRICS_ROUTE_ALLOWLIST: Array<{
  pattern: RegExp;
  reason: string;
}> = [
  {
    pattern: /^GET \/metrics\/export\/[a-z/-]+$/,
    reason:
      "session-only CSV export routes guarded by createExportSessionGuard",
  },
];

const metricsPath = (path: string) => path.replace(/:[A-Za-z]+/g, "x");

/**
 * Asserts every concrete /metrics/* route applies account scope: a bearer
 * request naming an unknown account is refused with 400 before the handler
 * (and so the provider) is reached. A route that skips the account-scope
 * middleware answers something else and is reported.
 */
async function assertMetricsRoutesApplyAccountScope(app: {
  routes: Array<{ method: string; path: string }>;
  request: (path: string, init?: RequestInit) => Response | Promise<Response>;
}): Promise<void> {
  const unscoped: string[] = [];
  const paths = new Set(
    app.routes
      .filter((r) => r.method === "GET" && r.path.startsWith("/metrics/"))
      .map((r) => metricsPath(r.path)),
  );
  for (const path of paths) {
    const res = await app.request(`${path}?accountId=acct_unknown_sweep`, {
      headers: { Authorization: "Bearer sk_sweep_key" },
    });
    if (res.status !== 400) unscoped.push(`${path} -> ${res.status}`);
  }
  if (unscoped.length > 0) {
    throw new Error(
      `/metrics/* routes that do not apply account scope: ${unscoped.join(", ")}`,
    );
  }
}

function makeMetricsApp(qualityTabEnabled = false) {
  return createMetricsApp(
    parseApiKeys("admin:sk_sweep_key:*"),
    makeAccountsClientMock(async () => []),
    {
      provider: unreachableProvider,
      sessionSecret: "sweep-session-secret-32-bytes-min",
      qualityTabEnabled,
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

  it("authenticated app with the Quality tab on: Quality routes are mounted and reject unauthenticated requests", async () => {
    const app = makeMetricsApp(true);
    expect(
      app.routes.some(
        (r) => r.method === "GET" && r.path.startsWith("/metrics/quality/"),
      ),
    ).toBe(true);
    expect(
      app.routes.some(
        (r) => r.method === "GET" && r.path === "/metrics/quality/reviewers",
      ),
    ).toBe(true);
    expect(
      app.routes.some(
        (r) =>
          r.method === "GET" &&
          r.path === "/metrics/quality/sibling-usefulness",
      ),
    ).toBe(true);
    expect(
      app.routes.some(
        (r) => r.method === "GET" && r.path === "/metrics/quality/adherence",
      ),
    ).toBe(true);
    expect(
      app.routes.some(
        (r) => r.method === "GET" && r.path === "/metrics/quality/blocks",
      ),
    ).toBe(true);
    for (const sub of ["trend", "compare", "skipped", "runs"]) {
      expect(
        app.routes.some(
          (r) =>
            r.method === "GET" &&
            r.path === `/metrics/quality/adherence/${sub}`,
        ),
      ).toBe(true);
    }
    await assertRoutesAuthenticated(app, {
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

  it("export routes are mounted, reject unauthenticated requests and are not on the public app", async () => {
    const app = makeMetricsApp();
    const registered = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
    for (const group of EXPORT_GROUPS) {
      const path = `/metrics/export/${group}`;
      expect(registered.has(`GET ${path}`)).toBe(true);
      expect((await app.request(path)).status).toBe(401);
      const bearer = await app.request(path, {
        headers: { Authorization: "Bearer sk_sweep_key" },
      });
      expect([401, 403]).toContain(bearer.status);
      const pub = createPublicMetricsApp(unreachableProvider);
      expect((await pub.request(`/public${path}`)).status).toBe(404);
    }
  });

  it("Quality export routes are mounted only with the switch on and reject unauthenticated and bearer-only requests", async () => {
    const off = makeMetricsApp(false);
    const on = makeMetricsApp(true);
    const registered = (a: typeof on) =>
      new Set(a.routes.map((r) => `${r.method} ${r.path}`));
    for (const group of QUALITY_EXPORT_GROUPS) {
      const path = `/metrics/export/${group}`;
      expect(registered(off).has(`GET ${path}`)).toBe(false);
      expect(registered(on).has(`GET ${path}`)).toBe(true);
      expect((await on.request(path)).status).toBe(401);
      const bearer = await on.request(path, {
        headers: { Authorization: "Bearer sk_sweep_key" },
      });
      expect([401, 403]).toContain(bearer.status);
      const pub = createPublicMetricsApp(unreachableProvider);
      expect((await pub.request(`/public${path}`)).status).toBe(404);
    }
  });

  it("identity routes /metrics/accounts and /metrics/me declare a policy, reject unauthenticated requests and are not on the public app", async () => {
    const app = makeMetricsApp();
    const declared = enumerateRoutes(app);
    for (const path of ["/metrics/accounts", "/metrics/me"]) {
      const route = declared.find((r) => r.method === "GET" && r.path === path);
      expect(route?.policy).toBeDefined();
      expect((await app.request(path)).status).toBe(401);
      const pub = createPublicMetricsApp(unreachableProvider);
      expect((await pub.request(`/public${path}`)).status).toBe(404);
    }
    expect(declared.filter((r) => !r.policy)).toEqual([]);
  });

  it("every /metrics/* route is registered through registerWithAuthz with a real policy, unless allowlisted", () => {
    for (const quality of [false, true]) {
      const app = makeMetricsApp(quality);
      const declared = enumerateRoutes(app);
      const declaredKeys = new Set(
        declared.map((r) => `${r.method} ${r.path}`),
      );
      const bare = app.routes
        .filter((r) => r.method !== "ALL" && r.path.startsWith("/metrics/"))
        .map((r) => `${r.method} ${r.path}`)
        .filter((k) => !declaredKeys.has(k))
        .filter(
          (k) =>
            !UNDECLARED_METRICS_ROUTE_ALLOWLIST.some((a) => a.pattern.test(k)),
        );
      expect(bare).toEqual([]);
      for (const r of declared.filter((d) => d.path.startsWith("/metrics/"))) {
        const policy = r.policy;
        expect(policy).toBeDefined();
        if (policy?.kind === "custom") {
          // The policy is a real check, not a no-op: it rejects a missing
          // caller and a scoped token.
          const ctx = (caller?: { name: string; scope: string }) =>
            ({ get: () => caller }) as never;
          expect(() => policy.check(ctx())).toThrow();
          expect(() => policy.check(ctx({ name: "t", scope: "c1" }))).toThrow();
          expect(() =>
            policy.check(ctx({ name: "t", scope: "*" })),
          ).not.toThrow();
        }
      }
    }
  });

  it("every /metrics/* route applies account scope", async () => {
    await assertMetricsRoutesApplyAccountScope(makeMetricsApp(false));
    await assertMetricsRoutesApplyAccountScope(makeMetricsApp(true));
  });

  it("the account-scope sweep fails for a route that does not apply account scope", async () => {
    const unscoped = new Hono();
    unscoped.get("/metrics/unscoped", (c) => c.json({ ok: true }));
    await expect(
      assertMetricsRoutesApplyAccountScope(unscoped),
    ).rejects.toThrow(/\/metrics\/unscoped/);
  });
});
