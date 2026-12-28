/**
 * metrics/src/api.stages.smoke.test.ts
 * Smoke: GET /metrics/quality/stages route shape, range validation, the 404
 * while the Quality switch is off and the 501 for providers without stage
 * support. Hand-built provider double, dashboardDevAuth bypass.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { computeStageNumbers } from "./lib/stage-metrics.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type {
  MetricsProvider,
  QueryDateRange,
  StageMetrics,
} from "./metrics-provider.ts";
import { StageResultSchema } from "./schemas.ts";

const RESULT: StageMetrics = {
  from: "2026-11-11T08:00:00.000Z",
  to: "2026-11-18T07:59:59.999Z",
  stages: computeStageNumbers({
    specs: [],
    plannedTasks: [],
    prs: [],
    shippedTasks: [],
    from: "2026-11-11T08:00:00.000Z",
    to: "2026-11-18T07:59:59.999Z",
  }),
  meta: { generatedAt: "2026-11-18T12:00:00.000Z" },
};

function makeApp(provider: MetricsProvider, qualityTabEnabled = true) {
  return createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    { provider, sessionSecret: "", dashboardDevAuth: true, qualityTabEnabled },
  );
}

const base: MetricsProvider = {
  query: async () => ({ columns: [], results: [] }) as never,
};

describe("GET /metrics/quality/stages", () => {
  test("returns the stage numbers, valid against the schema, with null for unavailable", async () => {
    const seen: QueryDateRange[] = [];
    const app = makeApp({
      ...base,
      stages: async (_s, range) => {
        seen.push(range);
        return RESULT;
      },
    });
    const res = await app.request("/metrics/quality/stages?preset=7d");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(StageResultSchema.safeParse(body).success).toBe(true);
    expect(body.stages.planSession.editedAfterPlanning.value).toBeNull();
    expect(seen).toEqual(["7d"]);
  });

  test("custom range needs both ends", async () => {
    const app = makeApp({ ...base, stages: async () => RESULT });
    const res = await app.request("/metrics/quality/stages?from=2026-11-01");
    expect(res.status).toBe(400);
  });

  test("501 when the provider has no stage support", async () => {
    const res = await makeApp(base).request("/metrics/quality/stages");
    expect(res.status).toBe(501);
  });

  test("404 while the Quality tab switch is off", async () => {
    const res = await makeApp(
      { ...base, stages: async () => RESULT },
      false,
    ).request("/metrics/quality/stages");
    expect(res.status).toBe(404);
  });
});
