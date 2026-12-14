/**
 * metrics/src/api.reviewers.smoke.test.ts
 * Smoke (metrics-quality-tab 5.6): GET /metrics/quality/reviewers — one row
 * per reviewer type with ratios, authenticated only, 404 while the Quality
 * tab is off. Real TaskStoreProvider over a recorded task-store double; no
 * mock.module(), no globals.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import type { ReviewPassSummaryRecord } from "./lib/task-store-client.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./providers/task-store-recorded.ts";
import { ReviewersResultSchema } from "./schemas.ts";

const ZERO_AGG = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
};

const SUMMARY: ReviewPassSummaryRecord = {
  reviewers: [
    {
      reviewerType: "shipwright:code-reviewer",
      passes: 4,
      returned: 6,
      survived: 3,
      posted: 2,
      caughtAlone: 2,
      alsoRaised: 1,
    },
    {
      reviewerType: "shipwright:spec-compliance-reviewer",
      passes: 2,
      returned: 0,
      survived: 0,
      posted: 0,
      caughtAlone: 0,
      alsoRaised: 0,
    },
  ],
};

function makeApp(opts: { quality?: boolean; provider?: MetricsProvider } = {}) {
  const store = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient(
      [],
      [],
      [],
      [],
      [],
      undefined,
      true,
      undefined,
      [],
      2,
      [],
      SUMMARY,
    ),
  );
  const provider =
    opts.provider ??
    new TaskStoreProvider(
      store,
      new RecordedAdminMetricsClient({
        totals: ZERO_AGG,
        byAgent: [],
        byCron: [],
        byModel: [],
        daily: [],
        byCronModel: [],
        byPhase: [],
      }),
      FixedClock("2026-06-20T12:00:00.000Z"),
    );
  const app = createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    {
      provider,
      sessionSecret: "",
      dashboardDevAuth: true,
      qualityTabEnabled: opts.quality ?? true,
    },
  );
  return { app, store };
}

describe("GET /metrics/quality/reviewers", () => {
  test("one row per reviewer type with ratios and ran-when-configured unavailable", async () => {
    const { app } = makeApp();
    const res = await app.request("/metrics/quality/reviewers?preset=7d");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(() => ReviewersResultSchema.parse(body.data)).not.toThrow();
    const [code, spec] = body.data.reviewers;
    expect(body.data.reviewers).toHaveLength(2);
    expect(code).toMatchObject({
      reviewerType: "shipwright:code-reviewer",
      passes: 4,
      returned: 6,
      findingsPerPass: 1.5,
      shareUpheld: { survived: 3, returned: 6, ratio: 0.5 },
      ranWhenConfigured: { available: false, value: null },
    });
    expect(spec.shareUpheld.ratio).toBeNull();
    expect(code).not.toHaveProperty("rejectedAtPatch");
    expect(body.meta.dateRange).toBeDefined();
  });

  test("passes the range to the task store (since inclusive, until exclusive)", async () => {
    const { app, store } = makeApp();
    await app.request(
      "/metrics/quality/reviewers?from=2026-06-01&to=2026-06-03",
    );
    const call = store.calls.find((c) => c.method === "getReviewPassSummary");
    const p = call?.params as { since: string; until: string };
    expect(p.since).toBe("2026-06-01T07:00:00.000Z");
    expect(p.until).toBe("2026-06-04T07:00:00.000Z");
  });

  test("a half-open custom range is a 400", async () => {
    const { app } = makeApp();
    const res = await app.request("/metrics/quality/reviewers?from=2026-06-01");
    expect(res.status).toBe(400);
  });

  test("501 when the provider lacks the summary", async () => {
    const { app } = makeApp({ provider: { query: async () => ({}) as never } });
    const res = await app.request("/metrics/quality/reviewers");
    expect(res.status).toBe(501);
  });

  test("404 while the Quality tab is off", async () => {
    const { app } = makeApp({ quality: false });
    expect((await app.request("/metrics/quality/reviewers")).status).toBe(404);
  });

  test("is absent from the public app", async () => {
    const pub = createPublicMetricsApp({ query: async () => ({}) as never });
    expect(
      (await pub.request("/public/metrics/quality/reviewers")).status,
    ).toBe(404);
  });
});
