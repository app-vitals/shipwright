/**
 * metrics/src/api.clean-first-review.smoke.test.ts
 * Smoke: the GET /metrics/summary and /metrics/trends clean-first-review
 * contract over the real HttpTaskStoreClient + TaskStoreProvider fed recorded,
 * paginated /prs pages (injected FetchLike; no mock.module, no global
 * overrides). Numerator and denominator are returned; the rate is null only
 * when no merged Shipwright-origin PR in range was reviewed.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { HttpTaskStoreClient } from "./lib/task-store-client.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  createRecordedPrsFetch,
  PAGE_1,
  PAGE_2,
  RecordedAdminMetricsClient,
} from "./providers/task-store-recorded.ts";
import { SummaryResultSchema } from "./schemas.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };

function makeApp() {
  const client = new HttpTaskStoreClient(
    "http://store.test",
    "k",
    createRecordedPrsFetch({ "": PAGE_1, "cursor-2": PAGE_2 }),
  );
  const provider = new TaskStoreProvider(
    client,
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
  );
  return createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    { provider, sessionSecret: "", dashboardDevAuth: true },
  );
}

async function get(path: string) {
  const res = await makeApp().request(path);
  expect(res.status).toBe(200);
  return (await res.json()).data;
}

describe("GET /metrics/summary clean first review", () => {
  test("response body matches SummaryResultSchema", async () => {
    const d = await get("/metrics/summary?preset=30d");
    expect(() => SummaryResultSchema.parse(d)).not.toThrow();
  });

  test.each([
    ["?preset=today", 1, 1, 100],
    ["?preset=7d", 2, 1, 50],
    ["?preset=30d", 3, 2, 66.67],
  ] as const)(
    "%s -> denominator %d, numerator %d, rate %d",
    async (qs, total, clean, rate) => {
      const d = await get(`/metrics/summary${qs}`);
      expect(d.cleanFirstReviewTotal).toBe(total);
      expect(d.cleanFirstReviewClean).toBe(clean);
      expect(d.cleanFirstReviewRate).toBe(rate);
    },
  );

  test("a patched PR is in the denominator and not the numerator", async () => {
    const d = await get("/metrics/summary?from=2026-06-05&to=2026-06-09");
    expect(d.cleanFirstReviewTotal).toBe(1);
    expect(d.cleanFirstReviewClean).toBe(0);
    expect(d.cleanFirstReviewRate).toBe(0);
  });

  test("rate is null and counts are zero when nothing qualifies", async () => {
    const d = await get("/metrics/summary?from=2026-06-01&to=2026-06-04");
    expect(d.cleanFirstReviewTotal).toBe(0);
    expect(d.cleanFirstReviewClean).toBe(0);
    expect(d.cleanFirstReviewRate).toBeNull();
  });

  test("removed review fields are not in the response", async () => {
    const d = await get("/metrics/summary?preset=30d");
    for (const k of [
      "reviewsTotal",
      "reviewsShipIt",
      "reviewShipItRate",
      "avgReviewIterations",
    ]) {
      expect(d).not.toHaveProperty(k);
    }
  });
});

describe("GET /metrics/trends clean first review", () => {
  test("series sums match the summary headline", async () => {
    const d = await get("/metrics/trends?preset=30d");
    const total = d.rows.reduce(
      (n: number, r: { cleanFirstReviewTotal: number }) =>
        n + r.cleanFirstReviewTotal,
      0,
    );
    const clean = d.rows.reduce(
      (n: number, r: { cleanFirstReviewClean: number }) =>
        n + r.cleanFirstReviewClean,
      0,
    );
    const s = await get("/metrics/summary?preset=30d");
    expect(total).toBe(s.cleanFirstReviewTotal);
    expect(clean).toBe(s.cleanFirstReviewClean);
    expect(d.rows[0]).not.toHaveProperty("reviewsShipIt");
    expect(d.rows[0]).not.toHaveProperty("reviews");
  });
});
