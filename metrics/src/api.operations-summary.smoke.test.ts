/**
 * metrics/src/api.operations-summary.smoke.test.ts
 * Smoke: GET /metrics/summary carries the additive Operations headline fields
 * (metrics-operations-tab-5.1) and still matches SummaryResultSchema, over the
 * recorded task-store double (no mock.module, no global overrides).
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./providers/task-store-recorded.ts";
import { SummaryResultSchema } from "./schemas.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };

function makeApp(repo?: string) {
  const store = new RecordedTaskStoreClient(
    [
      {
        id: "T-1",
        status: "deployed",
        repo: "org/alpha",
        createdAt: "2026-06-09T00:00:00.000Z",
        mergedAt: "2026-06-09T10:00:00.000Z",
        deployedAt: "2026-06-09T13:00:00.000Z",
      },
    ],
    [
      {
        id: "p1",
        repo: "org/alpha",
        prNumber: 1,
        state: "merged",
        origin: "shipwright",
        createdAt: "2026-06-09T00:00:00.000Z",
        mergedAt: "2026-06-09T10:00:00.000Z",
      },
      {
        id: "p2",
        repo: "org/beta",
        prNumber: 2,
        state: "merged",
        origin: "human",
        createdAt: "2026-06-09T00:00:00.000Z",
        mergedAt: "2026-06-09T11:00:00.000Z",
      },
    ],
    [],
    [],
    [],
    undefined,
    true,
    undefined,
    [{ waitingTasks: [{ id: "W-1", kind: "hitl", title: "t" }] }],
  );
  const provider = new TaskStoreProvider(
    store,
    new RecordedAdminMetricsClient({
      totals: ZERO,
      byAgent: [],
      byCron: [],
      byModel: [],
      daily: [],
      byCronModel: [],
      byPhase: [],
    }),
    FixedClock("2026-06-10T12:00:00.000Z"),
    repo,
  );
  return createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    { provider, sessionSecret: "", dashboardDevAuth: true },
  );
}

async function summary(app = makeApp()) {
  const res = await app.request("/metrics/summary?preset=30d");
  expect(res.status).toBe(200);
  return (await res.json()).data;
}

describe("GET /metrics/summary operations headline", () => {
  test("returns every headline field and matches the schema", async () => {
    const d = await summary();
    expect(() => SummaryResultSchema.parse(d)).not.toThrow();
    expect(d.shipwrightPrsMerged).toBe(1);
    expect(d.mergedPrsTotal).toBe(2);
    expect(d.shipwrightShare).toBe(50);
    expect(d.shipwrightPrsMerged7d).toBe(1);
    expect(d.avgMergeToDeployedHours).toBe(3);
    expect(d.mergeToDeployedTasks).toBe(1);
    expect(d.cronTasksCreated).toBe(0);
    expect(d.cronTasksShipped).toBe(0);
    expect(d.waitingOnPersonCount).toBe(1);
    expect(d.noCoverageRepos).toEqual(["org/alpha", "org/beta"]);
  });

  test("the public surface leaves fleet-wide figures null", async () => {
    const d = await summary(makeApp("org/alpha"));
    expect(() => SummaryResultSchema.parse(d)).not.toThrow();
    expect(d.cronTasksCreated).toBeNull();
    expect(d.waitingOnPersonCount).toBeNull();
    expect(d.mergedPrsTotal).toBe(1);
  });
});
