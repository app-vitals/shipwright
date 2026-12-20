/**
 * metrics/src/api.quality-plan.smoke.test.ts
 * Smoke (metrics-quality-tab-5.10): GET /metrics/quality/plan route contract —
 * shape, range handling, the 501 for providers without it and the Quality
 * switch guard. Hand-built provider double, dashboardDevAuth bypass.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp, type MetricsDeps } from "./api.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type {
  BackToThePlan,
  MetricsProvider,
  QueryDateRange,
} from "./metrics-provider.ts";
import { BackToThePlanResultSchema } from "./schemas.ts";

const rate = (pass: number, known: number) => ({ pass, known });

const RESULT: BackToThePlan = {
  from: "2026-11-11T08:00:00.000Z",
  to: "2026-11-18T07:59:59.999Z",
  byComplexity: [
    {
      key: "2",
      tasks: 4,
      commits: rate(2, 3),
      ci: rate(3, 3),
      review: rate(2, 2),
      overall: rate(2, 3),
    },
  ],
  byEntryPoint: [
    {
      key: "prd",
      tasks: 5,
      commits: rate(3, 4),
      ci: rate(4, 4),
      review: rate(3, 3),
      overall: rate(3, 4),
    },
  ],
  byModel: [
    {
      key: null,
      tasks: 1,
      commits: rate(0, 0),
      ci: rate(0, 0),
      review: rate(0, 0),
      overall: rate(0, 0),
    },
  ],
  plans: [
    {
      planDocumentId: "doc-1",
      session: "sess",
      pluginVersion: null,
      model: null,
      ranBy: null,
      stamped: false,
      tasks: 10,
      perfect: rate(4, 10),
      editedAfterPlanning: { edited: 3, tasks: 10 },
    },
  ],
  meta: { generatedAt: "2026-11-18T12:00:00.000Z", accountId: null },
};

const EMPTY = async () => ({ columns: [], results: [], types: [] });

function makeApp(provider: MetricsProvider, qualityTabEnabled = true) {
  const deps: MetricsDeps = {
    provider,
    sessionSecret: "",
    dashboardDevAuth: true,
    qualityTabEnabled,
  };
  return createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    deps,
  );
}

describe("GET /metrics/quality/plan", () => {
  test("returns the provider result, conforming to the schema", async () => {
    const seen: QueryDateRange[] = [];
    const app = makeApp({
      query: EMPTY,
      backToThePlan: async (_s, range) => {
        seen.push(range);
        return RESULT;
      },
    });
    const res = await app.request("/metrics/quality/plan?preset=7d");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(BackToThePlanResultSchema.safeParse(body).success).toBe(true);
    expect(body.plans[0].perfect).toEqual({ pass: 4, known: 10 });
    expect(body.plans[0].editedAfterPlanning).toEqual({ edited: 3, tasks: 10 });
    expect(body.byModel[0].key).toBeNull();
    expect(body.byEntryPoint[0]).toMatchObject({
      key: "prd",
      tasks: 5,
      overall: { pass: 3, known: 4 },
    });
    expect(seen).toEqual(["7d"]);
  });

  test("custom from/to is passed through; defaults to today", async () => {
    const seen: QueryDateRange[] = [];
    const app = makeApp({
      query: EMPTY,
      backToThePlan: async (_s, range) => {
        seen.push(range);
        return RESULT;
      },
    });
    await app.request("/metrics/quality/plan?from=2026-11-01&to=2026-11-03");
    await app.request("/metrics/quality/plan");
    expect(seen).toEqual([{ from: "2026-11-01", to: "2026-11-03" }, "today"]);
  });

  test("400 when only one of from/to is given", async () => {
    const app = makeApp({ query: EMPTY, backToThePlan: async () => RESULT });
    expect(
      (await app.request("/metrics/quality/plan?from=2026-11-01")).status,
    ).toBe(400);
  });

  test("501 when the provider has no back-to-the-plan support", async () => {
    const res = await makeApp({ query: EMPTY }).request(
      "/metrics/quality/plan",
    );
    expect(res.status).toBe(501);
  });

  test("500 when the provider read fails", async () => {
    const app = makeApp({
      query: EMPTY,
      backToThePlan: async () => {
        throw new Error("boom");
      },
    });
    expect((await app.request("/metrics/quality/plan")).status).toBe(500);
  });

  test("404 while the Quality switch is off", async () => {
    const app = makeApp(
      { query: EMPTY, backToThePlan: async () => RESULT },
      false,
    );
    expect((await app.request("/metrics/quality/plan")).status).toBe(404);
  });
});
