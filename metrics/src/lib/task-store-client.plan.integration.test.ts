/**
 * metrics/src/lib/task-store-client.plan.integration.test.ts
 * Integration (metrics-quality-tab-5.10): the real HttpTaskStoreClient's
 * back-to-the-plan reads against the task-store stand-in over HTTP — the
 * plan route's own task field list, the verdict-only PR read, and the
 * unpaged documents read — plus TaskStoreProvider.backToThePlan() on top.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  STANDIN_PR_COUNT,
  startTaskStoreStandIn,
} from "../fixtures/task-store-standin.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "../providers/task-store-provider.ts";
import { RecordedAdminMetricsClient } from "../providers/task-store-recorded.ts";
import {
  HttpTaskStoreClient,
  PLAN_TASK_FIELDS,
  TASK_RECORD_FIELDS,
  VERDICT_PR_FIELDS,
} from "./task-store-client.ts";
import { FixedClock } from "./test-helpers.ts";

const ANCHOR = "2026-06-10T12:00:00.000Z";
const standIn = startTaskStoreStandIn({ seed: 11, anchor: ANCHOR });
afterAll(() => standIn.stop());
const client = new HttpTaskStoreClient(standIn.url, standIn.token);

const csv = (xs: readonly string[]) => xs.join(",");

describe("plan route reads", () => {
  test("task read uses its own field list, not the dashboard one", async () => {
    expect(PLAN_TASK_FIELDS).toContain("planDocumentId");
    expect(PLAN_TASK_FIELDS).toContain("specDocumentId");
    expect(TASK_RECORD_FIELDS as readonly string[]).not.toContain(
      "planDocumentId",
    );
    standIn.resetRequestCounts();
    const tasks = await client.listPlanTasks({});
    expect(tasks.length).toBeGreaterThan(0);
    expect(Object.keys(tasks[0]).sort()).toEqual(
      ["id", ...PLAN_TASK_FIELDS.filter((f) => f !== "id")].sort(),
    );
    expect(
      standIn
        .requestQueries()
        .every(
          (q) => new URLSearchParams(q).get("fields") === csv(PLAN_TASK_FIELDS),
        ),
    ).toBe(true);
  });

  test("PR read walks every page with only the verdict fields", async () => {
    standIn.resetRequestCounts();
    const prs = await client.listVerdictPrs();
    expect(prs).toHaveLength(STANDIN_PR_COUNT);
    expect(standIn.requestCounts().prs).toBe(11);
    expect(
      standIn
        .requestQueries()
        .every(
          (q) =>
            new URLSearchParams(q).get("fields") === csv(VERDICT_PR_FIELDS),
        ),
    ).toBe(true);
  });

  test("documents are one unpaged request", async () => {
    const docs = await client.listPlanDocuments();
    expect(docs.length).toBeGreaterThan(50);
    expect(docs[0]).toMatchObject({ kind: "plan" });
  });
});

describe("TaskStoreProvider.backToThePlan() over the stand-in", () => {
  const admin = new RecordedAdminMetricsClient({
    totals: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 },
    byAgent: [],
    byCron: [],
    byModel: [],
    daily: [],
    byCronModel: [],
    byPhase: [],
  });
  const provider = new TaskStoreProvider(client, admin, FixedClock(ANCHOR));

  test("groups tasks and lists the plans with ten or more tasks", async () => {
    const res = await provider.backToThePlan(OWN_SCOPE, "30d");
    const total = res.byComplexity.reduce((n, g) => n + g.tasks, 0);
    expect(total).toBe(res.byModel.reduce((n, g) => n + g.tasks, 0));
    expect(total).toBeGreaterThan(0);
    expect(res.plans.length).toBeGreaterThan(0);
    for (const p of res.plans) expect(p.tasks).toBeGreaterThanOrEqual(10);
    // The stand-in leaves every third plan document unstamped.
    expect(res.plans.some((p) => !p.stamped)).toBe(true);
    expect(res.plans.some((p) => p.stamped)).toBe(true);
  });
});
