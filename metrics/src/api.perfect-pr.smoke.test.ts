/**
 * metrics/src/api.perfect-pr.smoke.test.ts
 * Smoke: GET /metrics/quality/perfect-pr route shape, range validation, the
 * 404 while the Quality switch is off and the 501 for providers without
 * support. Hand-built provider double, dashboardDevAuth bypass.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import { aggregatePerfectPrs } from "./lib/perfect-pr.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type {
  MetricsProvider,
  PerfectPrMetrics,
  QueryDateRange,
} from "./metrics-provider.ts";
import { PerfectPrResultSchema } from "./schemas.ts";

const RESULT: PerfectPrMetrics = {
  from: "2026-11-11T08:00:00.000Z",
  to: "2026-11-18T07:59:59.999Z",
  ...aggregatePerfectPrs(
    [
      {
        id: "p1",
        origin: "shipwright",
        state: "merged",
        mergedAt: "2026-11-12T00:00:00.000Z",
        verdictOutcome: "perfect",
        verdictCommits: "pass",
        verdictCi: "pass",
        verdictReview: "pass",
      },
    ] as never,
    {
      from: "2026-11-11T08:00:00.000Z",
      to: "2026-11-18T07:59:59.999Z",
      weekOf: () => "2026-11-09",
    },
  ),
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

describe("GET /metrics/quality/perfect-pr", () => {
  test("returns headline, parts, counts, strict and an empty releases list", async () => {
    const seen: QueryDateRange[] = [];
    const app = makeApp({
      ...base,
      perfectPr: async (_s, range) => {
        seen.push(range);
        return RESULT;
      },
    });
    const res = await app.request("/metrics/quality/perfect-pr?preset=7d");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(PerfectPrResultSchema.safeParse(body).success).toBe(true);
    expect(body.headline).toMatchObject({ perfect: 1, missed: 0, final: 1 });
    expect(body.trend.releases).toEqual([]);
    expect(seen).toEqual(["7d"]);
  });

  test("custom range needs both ends", async () => {
    const app = makeApp({ ...base, perfectPr: async () => RESULT });
    const res = await app.request(
      "/metrics/quality/perfect-pr?from=2026-11-01",
    );
    expect(res.status).toBe(400);
  });

  test("501 when the provider has no perfect-PR support", async () => {
    const res = await makeApp(base).request("/metrics/quality/perfect-pr");
    expect(res.status).toBe(501);
  });

  test("404 while the Quality tab switch is off", async () => {
    const res = await makeApp(
      { ...base, perfectPr: async () => RESULT },
      false,
    ).request("/metrics/quality/perfect-pr");
    expect(res.status).toBe(404);
  });

  test("without the new params the response has no groups or missed keys, byte-identical", async () => {
    const app = makeApp({ ...base, perfectPr: async () => RESULT });
    const text = await (
      await app.request("/metrics/quality/perfect-pr?preset=7d")
    ).text();
    expect(text).toBe(JSON.stringify(RESULT));
    const week = await (
      await app.request("/metrics/quality/perfect-pr?preset=7d&groupBy=week")
    ).text();
    expect(week).toBe(text);
  });

  test("groupBy=repo|account and includeMissed/limit reach the provider; compare keeps the trend bucket", async () => {
    const calls: unknown[][] = [];
    const app = makeApp({
      ...base,
      perfectPr: async (_scope, _r, groupBy, opts) => {
        calls.push([groupBy, opts]);
        return RESULT;
      },
    });
    await app.request("/metrics/quality/perfect-pr?groupBy=repo");
    await app.request(
      "/metrics/quality/perfect-pr?groupBy=account&includeMissed=true&limit=5&compare=previous",
    );
    expect(calls).toEqual([
      ["repo", undefined],
      ["account", { includeMissed: true, limit: 5 }],
      ["week", undefined],
    ]);
  });

  test("rejects a bad groupBy or an out-of-range limit", async () => {
    const app = makeApp({ ...base, perfectPr: async () => RESULT });
    for (const q of [
      "groupBy=hour",
      "limit=0",
      "limit=201",
      "includeMissed=1",
    ]) {
      const res = await app.request(`/metrics/quality/perfect-pr?${q}`);
      expect(res.status).toBe(400);
    }
  });

  test("fixture provider serves groupBy=repo and includeMissed in the response schema", async () => {
    const app = makeApp(createFixtureTaskStoreProvider());
    const res = await app.request(
      "/metrics/quality/perfect-pr?preset=30d&groupBy=repo&includeMissed=true",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(PerfectPrResultSchema.safeParse(body).success).toBe(true);
    expect(Array.isArray(body.groups)).toBe(true);
    expect(Array.isArray(body.missedPrs)).toBe(true);
    expect(typeof body.missedTotal).toBe("number");
    expect(body.trend.groupBy).toBe("week");
  });
});
