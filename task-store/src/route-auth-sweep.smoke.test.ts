/**
 * task-store/src/route-auth-sweep.smoke.test.ts
 *
 * Every route of the task-store app must reject an unauthenticated request, or
 * be on the explicit public list with a reason. Mounted in-process with fakes
 * that throw if an unauthenticated request reaches them.
 *
 * Route modules swept (all mounted by createTaskStoreApp):
 *   task-store/src/routes/adherence-facts.ts
 *   task-store/src/routes/advisory-sibling-findings.ts
 *   task-store/src/routes/block-episodes.ts
 *   task-store/src/routes/blocked-summary.ts
 *   task-store/src/routes/ci-result-reads.ts
 *   task-store/src/routes/coverage-snapshots.ts
 *   task-store/src/routes/cron-runs.ts
 *   task-store/src/routes/documents.ts
 *   task-store/src/routes/gate-events.ts
 *   task-store/src/routes/patrol-findings.ts
 *   task-store/src/routes/prs.ts
 *   task-store/src/routes/readiness-catalogue.ts
 *   task-store/src/routes/readiness-snapshots.ts
 *   task-store/src/routes/readiness-summary.ts
 *   task-store/src/routes/review-findings.ts
 *   task-store/src/routes/review-pass-sibling-usage.ts
 *   task-store/src/routes/review-pass-summary.ts
 *   task-store/src/routes/sessions.ts
 *   task-store/src/routes/system-crons.ts
 *   task-store/src/routes/task-summaries.ts
 *   task-store/src/routes/tasks.ts
 *   task-store/src/routes/tokens.ts
 *   task-store/src/routes/verification-checks.ts
 *   task-store/src/routes/whoami.ts
 */

import { describe, expect, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
  sweepRouteAuth,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { Hono } from "hono";
import { createTaskStoreApp, type TaskStoreDeps } from "./app.ts";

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

const PUBLIC_ROUTES: PublicRoute[] = [
  {
    method: "GET",
    path: "/health",
    reason: "liveness probe; process-alive only",
  },
  {
    method: "GET",
    path: "/health/ready",
    reason: "readiness probe for the chart's readinessProbe",
  },
];

function makeApp() {
  return createTaskStoreApp({
    taskService: unreachable(),
    tokenService: {
      validate: async () => null,
    } as unknown as TaskStoreDeps["tokenService"],
    sessionService: unreachable(),
    sessionPlanService: unreachable(),
    pullRequestService: unreachable(),
    reviewPassService: unreachable(),
    verificationCheckService: unreachable(),
    documentService: unreachable(),
    coverageSnapshotService: unreachable(),
    editedAfterPlanningService: unreachable(),
    readinessSnapshotService: unreachable(),
    readinessSummaryService: unreachable(),
    repoCronRunService: unreachable(),
    patrolFindingService: unreachable(),
    systemCronService: unreachable(),
  });
}

describe("task-store route authentication sweep", () => {
  it("no route answers unauthenticated requests unless declared public", async () => {
    await assertRoutesAuthenticated(makeApp(), {
      publicRoutes: PUBLIC_ROUTES,
    });
  });

  it("the public allowlist is exactly /health and /health/ready", () => {
    expect(PUBLIC_ROUTES.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      "GET /health",
      "GET /health/ready",
    ]);
  });

  it("flags a route registered above the auth middleware that is not allowlisted", async () => {
    const fixture = new Hono();
    fixture.get("/health", (c) => c.json({ ok: true }));
    fixture.get("/leaky", (c) => c.json({ secret: true }));
    fixture.use("*", async (c, next) => {
      if (c.req.header("authorization") !== "Bearer valid") {
        return c.json({ error: "unauthorized" }, 401);
      }
      await next();
    });
    fixture.get("/protected", (c) => c.json({ ok: true }));

    const { open } = await sweepRouteAuth(fixture, {
      publicRoutes: [PUBLIC_ROUTES[0] as PublicRoute],
    });
    expect(open).toEqual([{ method: "GET", path: "/leaky", status: 200 }]);
    await expect(
      assertRoutesAuthenticated(fixture, {
        publicRoutes: [PUBLIC_ROUTES[0] as PublicRoute],
      }),
    ).rejects.toThrow("GET /leaky -> 200");
  });
});
