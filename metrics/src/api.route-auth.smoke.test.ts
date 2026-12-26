/**
 * metrics/src/api.route-auth.smoke.test.ts
 *
 * Default-deny, proven on the live route tables. The source scan cannot see
 * routes added through `registerWithAuthz` or with a path held in a variable
 * (see .shipwright/patterns/route-default-deny.yml), so this walks what is
 * actually registered.
 */

import { describe, expect, it } from "bun:test";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";

/** Stands in for any dependency: an anonymous request must never reach one. */
const stub: unknown = new Proxy(() => {}, {
  get: (_t, key) => (key === "then" ? undefined : stub),
  apply: () => stub,
});

type Routed = { routes: { method: string; path: string }[] };

// `ALL` entries are `use()` middleware here.
const routesOf = (app: Routed) => [
  ...new Set(
    app.routes
      .filter((r) => r.method !== "ALL")
      .map((r) => `${r.method} ${r.path}`),
  ),
];

describe("signed-in metrics app route auth", () => {
  const app = createMetricsApp(
    new Map(),
    stub as Parameters<typeof createMetricsApp>[1],
    {
      provider: stub,
      sessionSecret: "route-auth-fixture-secret-32-chars!!",
      // On, so the quality routes are registered and walked too.
      qualityTabEnabled: true,
    } as Parameters<typeof createMetricsApp>[2],
  );
  const routes = routesOf(app);

  it("refuses an anonymous caller on every route but /health", async () => {
    const open: string[] = [];
    for (const route of routes.filter((r) => r !== "GET /health")) {
      const [method = "", path = ""] = route.split(" ");
      const res = await app.request(path.replace(/:\w+(\{[^}]*\})?/g, "x"), {
        method,
      });
      // Browser pages under /dashboard redirect to sign-in; the rest are 401.
      const refused = path.startsWith("/dashboard") ? 302 : 401;
      if (res.status !== refused) open.push(`${route} -> ${res.status}`);
    }
    expect(open).toEqual([]);
    expect(routes.length).toBeGreaterThan(20);
  });
});

describe("public metrics app routes", () => {
  // Everything here is anonymous by design, so the list itself is the control:
  // add a route only when it is meant to be public.
  it("registers exactly the expected routes", () => {
    const app = createPublicMetricsApp(
      stub as Parameters<typeof createPublicMetricsApp>[0],
      "",
      undefined,
      undefined,
      true,
    );
    expect(routesOf(app).sort()).toEqual([
      "GET /public/dashboard",
      "GET /public/dashboard/",
      "GET /public/dashboard/app.js",
      "GET /public/dashboard/chart.js",
      "GET /public/dashboard/styles.css",
      "GET /public/metrics/features",
      "GET /public/metrics/merged-prs",
      "GET /public/metrics/summary",
      "GET /public/metrics/trends",
    ]);
  });
});
