/**
 * task-store/src/route-auth-sweep.smoke.test.ts
 *
 * Every route of the task-store app must reject an unauthenticated request, or
 * be on the explicit public list with a reason. Mounted in-process with fakes
 * that throw if an unauthenticated request reaches them.
 */

import { describe, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
} from "@app-vitals/agent-lib/route-auth-sweep";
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
});
