/**
 * metrics/src/api.sibling-usefulness.smoke.test.ts
 * Smoke: GET /metrics/quality/sibling-usefulness response shape, per-repo and
 * total figures, zeros for an empty window, range passed to the task store,
 * account scoping, range validation, 404 while the Quality switch is off, 501
 * for providers without support and absence from the public app. Real
 * TaskStoreProvider over a recorded task-store double.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import type {
  AdvisorySiblingFindingRecord,
  SiblingUsageRecord,
} from "./lib/task-store-client.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import { accountOnly, OWN_SCOPE } from "./metrics-provider.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./providers/task-store-recorded.ts";
import { SiblingUsefulnessResultSchema } from "./schemas.ts";

const ZERO_AGG = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
};

function usage(
  id: string,
  over: Partial<SiblingUsageRecord> & { accountId?: string } = {},
): SiblingUsageRecord {
  return {
    id,
    prRecordId: "pr1",
    passKey: "commit:a",
    repo: "o/a",
    reviewerType: "code",
    siblingMode: "available",
    siblingsOffered: ["o/sib"],
    siblingsOpened: [],
    privateScanStatus: "clean",
    privateScanReason: null,
    privateScanMs: 100,
    createdAt: "2026-06-18T10:00:00.000Z",
    ...over,
  };
}

function advisory(
  id: string,
  over: Partial<AdvisorySiblingFindingRecord> & { accountId?: string } = {},
): AdvisorySiblingFindingRecord {
  return {
    id,
    prRecordId: "pr1",
    passKey: "commit:a",
    repo: "o/a",
    reviewers: ["sib"],
    verification: "verified",
    siblingsRelied: ["o/sib"],
    createdAt: "2026-06-18T10:00:00.000Z",
    ...over,
  };
}

const ROWS = [
  usage("u1", { reviewerType: "sib", siblingsOpened: ["o/sib"] }),
  usage("u2", { reviewerType: "code" }),
  usage("u3", {
    prRecordId: "pr2",
    repo: "o/b",
    privateScanStatus: "timeout",
    privateScanMs: 300,
    siblingsOffered: [],
  }),
  usage("old", { createdAt: "2026-05-01T10:00:00.000Z" }),
  usage("other-acct", {
    accountId: "acc-b",
    prRecordId: "pr3",
    repo: "o/z",
  } as never),
];
const FINDINGS = [
  advisory("f1"),
  advisory("f2", { reviewers: ["sib", "code"], verification: "dropped" }),
  advisory("f3", {
    accountId: "acc-b",
    prRecordId: "pr3",
    repo: "o/z",
  } as never),
];

function makeApp(
  opts: {
    quality?: boolean;
    provider?: MetricsProvider;
    rows?: SiblingUsageRecord[];
    findings?: AdvisorySiblingFindingRecord[];
  } = {},
) {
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
      { reviewers: [] },
      [],
      [],
      undefined,
      [],
      {},
      opts.rows ?? ROWS,
      opts.findings ?? FINDINGS,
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

const PATH = "/metrics/quality/sibling-usefulness";

describe("GET /metrics/quality/sibling-usefulness", () => {
  test("returns per-repo and total figures matching the schema", async () => {
    const { app } = makeApp();
    const res = await app.request(`${PATH}?preset=7d`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(SiblingUsefulnessResultSchema.safeParse(body).success).toBe(true);
    expect(body.repos.map((r: { repo: string }) => r.repo)).toEqual([
      "o/a",
      "o/b",
      "o/z",
    ]);
    expect(body.repos[0]).toMatchObject({
      repo: "o/a",
      reviewsWithSiblingsOffered: 1,
      reviewsWithSiblingOpened: 1,
      advisoryFindings: 2,
      advisoryVerified: 1,
      verifiedShare: 0.5,
      advisoryNotRaisedBySameRepo: 1,
      scan: { statusCounts: { clean: 1 }, durationMs: { p50: 100, p95: 100 } },
    });
    expect(body.repos[1].scan).toEqual({
      statusCounts: { timeout: 1 },
      durationMs: { p50: 300, p95: 300 },
    });
    expect(body.total.reviewsWithSiblingsOffered).toBe(2);
    expect(body.total.scan.statusCounts).toEqual({ clean: 2, timeout: 1 });
  });

  test("an empty window returns no repos and zeros", async () => {
    const { app } = makeApp({ rows: [], findings: [] });
    const body = await (await app.request(`${PATH}?preset=7d`)).json();
    expect(SiblingUsefulnessResultSchema.safeParse(body).success).toBe(true);
    expect(body.repos).toEqual([]);
    expect(body.total).toEqual({
      reviewsWithSiblingsOffered: 0,
      reviewsWithSiblingOpened: 0,
      advisoryFindings: 0,
      advisoryVerified: 0,
      verifiedShare: 0,
      advisoryNotRaisedBySameRepo: 0,
      scan: { statusCounts: {}, durationMs: { p50: 0, p95: 0 } },
    });
  });

  test("passes the range to the task store (from inclusive, to exclusive)", async () => {
    const { app, store } = makeApp();
    await app.request(`${PATH}?from=2026-06-01&to=2026-06-03`);
    for (const method of [
      "listSiblingUsage",
      "listAdvisorySiblingFindings",
    ] as const) {
      const p = store.calls.find((c) => c.method === method)?.params as {
        from: string;
        to: string;
      };
      expect(p.from).toBe("2026-06-01T07:00:00.000Z");
      expect(p.to).toBe("2026-06-04T07:00:00.000Z");
    }
  });

  test("a window excludes rows outside it", async () => {
    const { app } = makeApp();
    const body = await (
      await app.request(`${PATH}?from=2026-04-30&to=2026-05-02`)
    ).json();
    expect(body.total.reviewsWithSiblingsOffered).toBe(1);
    expect(body.total.advisoryFindings).toBe(0);
  });

  test("a selected account reaches the task store and narrows the figures", async () => {
    const { store } = makeApp();
    const provider = new TaskStoreProvider(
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
    const b = await provider.siblingUsefulness(accountOnly("acc-b"), "7d");
    expect(b.repos.map((r) => r.repo)).toEqual(["o/z"]);
    expect(b.total.advisoryFindings).toBe(1);
    const sent = store.calls.find((c) => c.method === "listSiblingUsage");
    expect(sent?.params).toMatchObject({ accountId: "acc-b" });
  });

  test("one provider never serves its all-accounts result to a selected account", async () => {
    const { store } = makeApp();
    const provider = new TaskStoreProvider(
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
    const all = await provider.siblingUsefulness(OWN_SCOPE, "7d");
    expect(all.repos.map((r) => r.repo)).toEqual(["o/a", "o/b", "o/z"]);
    const b = await provider.siblingUsefulness(accountOnly("acc-b"), "7d");
    expect(b.repos.map((r) => r.repo)).toEqual(["o/z"]);
    expect(b.total.advisoryFindings).toBe(1);
    expect(store.count("listSiblingUsage")).toBe(2);
    expect(store.count("listAdvisorySiblingFindings")).toBe(2);
  });

  test("a half-open custom range is a 400", async () => {
    const { app } = makeApp();
    expect((await app.request(`${PATH}?from=2026-06-01`)).status).toBe(400);
  });

  test("501 when the provider lacks sibling usefulness", async () => {
    const { app } = makeApp({ provider: { query: async () => ({}) as never } });
    expect((await app.request(PATH)).status).toBe(501);
  });

  test("404 while the Quality tab is off", async () => {
    const { app } = makeApp({ quality: false });
    expect((await app.request(PATH)).status).toBe(404);
  });

  test("is absent from the public app", async () => {
    const pub = createPublicMetricsApp({ query: async () => ({}) as never });
    expect((await pub.request(`/public${PATH}`)).status).toBe(404);
  });
});
