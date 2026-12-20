/**
 * admin/src/coding/coding-route-coverage.smoke.test.ts
 *
 * Every `/agents/...` route the coding extension registers must reject an
 * unauthenticated request. The coding API authenticates one
 * `app.use("/agents/...", auth)` at a time, so a new route added without a
 * matching `use` would be open when this app is mounted alone; this sweep
 * fails on it. Mirrors task-store/src/route-auth-sweep.smoke.test.ts.
 */

import { describe, expect, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type SweepApp,
  sweepRouteAuth,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { Hono } from "hono";
import { createCodingAdminApiApp } from "./agents-api-coding.ts";

/** A fake service whose every method fails the test if it is reached. */
function unreachable<T>(): T {
  return new Proxy(
    {},
    {
      get: (_t, name) => () => {
        throw new Error(`${String(name)} must not be reached unauthenticated`);
      },
    },
  ) as T;
}

function makeCodingApp(): SweepApp &
  ReturnType<typeof createCodingAdminApiApp> {
  return createCodingAdminApiApp({
    agentService: unreachable(),
    agentPhaseMethodologyService: unreachable(),
    agentWorkQueueService: unreachable(),
    devTaskAdherenceService: unreachable(),
    runsSummaryService: unreachable(),
    agentTokenService: { validate: async () => null } as never,
    agentMemberService: unreachable(),
    sessionSecret: "s".repeat(32),
    adminApiKeys: new Map(),
  } as never);
}

describe("coding extension /agents route authentication coverage", () => {
  it("registers /agents routes, and none answers unauthenticated requests", async () => {
    const app = makeCodingApp();
    const agentRoutes = app.routes.filter(
      (r) => r.method !== "ALL" && r.path.startsWith("/agents/"),
    );
    expect(agentRoutes.length).toBeGreaterThan(0);
    // No public allowlist: every coding /agents route requires authentication.
    await assertRoutesAuthenticated(app, { publicRoutes: [] });
  });

  it("flags an /agents route registered without an auth middleware", async () => {
    const fixture = new Hono();
    fixture.use("/agents/:id/protected", async (c, next) => {
      if (c.req.header("authorization") !== "Bearer valid") {
        return c.json({ error: "unauthorized" }, 401);
      }
      await next();
    });
    fixture.get("/agents/:id/protected", (c) => c.json({ ok: true }));
    fixture.get("/agents/:id/forgot-auth", (c) => c.json({ secret: true }));

    const { open } = await sweepRouteAuth(fixture, { publicRoutes: [] });
    expect(open).toEqual([
      { method: "GET", path: "/agents/:id/forgot-auth", status: 200 },
    ]);
    await expect(
      assertRoutesAuthenticated(fixture, { publicRoutes: [] }),
    ).rejects.toThrow("GET /agents/:id/forgot-auth -> 200");
  });
});
