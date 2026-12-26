/**
 * metrics/src/api.readiness.smoke.test.ts
 * Smoke (RDY-5.1): GET /metrics/readiness — authenticated fleet readiness
 * roll-up passed through from the task store, with no public variant. Real
 * TaskStoreProvider over recorded fixtures; no mock.module(), no globals.
 */

import { describe, expect, test } from "bun:test";
import {
  createMetricsApp,
  createPublicMetricsApp,
  type MetricsDeps,
} from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import { parseApiKeys } from "./lib/api-auth.ts";
import type {
  ReadinessCatalogueRecord,
  TaskStoreClient,
} from "./lib/task-store-client.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./providers/task-store-recorded.ts";
import { ReadinessCatalogueSchema, ReadinessResultSchema } from "./schemas.ts";

const noopAccountsClient = makeAccountsClientMock(async () => []);
const apiKeys = parseApiKeys("admin:sk_made_up_admin:*");

const ZERO_AGG = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
};

const SUMMARY = {
  changeWindowDays: 30,
  percentAtOrAboveFloor: 50,
  repoCount: 2,
  staleCount: 0,
  rescorePendingCount: 0,
  levelDistribution: { "0": 0, "1": 0, "2": 1, "3": 0, "4": 1, "5": 0 },
  repos: [
    {
      repo: "org/alpha",
      level: 4,
      failingChecks: [],
      scoredAt: "2026-06-19T00:00:00.000Z",
      stale: false,
      catalogueVersion: 3,
      rescorePending: false,
      cronLevels: { "docs-freshness": 4, "entropy-patrol": 4 },
      levelChange: 1,
      anyOwnerRunning: true,
      crons: [
        {
          cron: "docs-freshness",
          level: 4,
          levelChange: 1,
          cronOff: null,
          failingAtNextLevel: false,
          openTasks: 0,
          waitingTasks: 0,
          session: "docs-freshness-alpha",
        },
      ],
    },
    {
      repo: "org/beta",
      level: 2,
      failingChecks: [
        {
          id: "ci-required",
          level: 3,
          owner: "ci-patrol",
          ownerRunning: true,
          title: "CI required",
          reason: "no required status checks",
        },
        {
          id: "preview-env",
          level: 3,
          owner: "environments-scan",
          ownerRunning: false,
          title: "Preview environment",
          reason: null,
        },
      ],
      scoredAt: "2026-06-19T00:00:00.000Z",
      stale: false,
      catalogueVersion: 3,
      rescorePending: false,
      cronLevels: null,
      levelChange: -1,
      anyOwnerRunning: true,
      crons: [
        {
          cron: "environments-scan",
          level: 2,
          levelChange: null,
          cronOff: "disabled" as const,
          failingAtNextLevel: true,
          openTasks: 2,
          waitingTasks: 1,
          session: "environments-scan-beta",
        },
      ],
    },
  ],
  trend: [
    {
      weekStart: "2026-06-13T12:00:00.000Z",
      weekEnd: "2026-06-20T12:00:00.000Z",
      percentAtOrAboveFloor: 50,
      repoCount: 2,
      catalogueVersions: [3],
      catalogueChange: false,
    },
  ],
};

const CATALOGUE: ReadinessCatalogueRecord = {
  version: 2,
  levels: [{ level: 1, question: "Can an agent find its way around?" }],
  checks: [
    { id: "ci-required", title: "CI required", level: 3, owner: "ci-patrol" },
  ],
  systemCrons: [
    { id: "docs-freshness", summary: "Keeps docs fresh", docsAnchor: "docs" },
  ],
  owners: [
    {
      id: "docs-freshness",
      joinsAt: 1,
      levels: [
        {
          level: 1,
          description: "Docs exist",
          docsAnchor: "docs-freshness-level-1",
          notYet: false,
        },
      ],
    },
  ],
};

function makeProvider(
  store: TaskStoreClient = new RecordedTaskStoreClient(
    [],
    [],
    [],
    [],
    [],
    SUMMARY,
    true,
    CATALOGUE,
  ),
): TaskStoreProvider {
  return new TaskStoreProvider(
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
}

const devAuthDeps: MetricsDeps = {
  provider: makeProvider(),
  sessionSecret: "",
  dashboardDevAuth: true,
};

describe("GET /metrics/readiness change window and new fields (RDY-15.2)", () => {
  function appWithCalls() {
    const store = new CallCountingTaskStoreClient(
      new RecordedTaskStoreClient([], [], [], [], [], SUMMARY, true, CATALOGUE),
    );
    const app = createMetricsApp(new Map(), noopAccountsClient, {
      provider: makeProvider(store),
      sessionSecret: "",
      dashboardDevAuth: true,
    });
    return { app, store };
  }

  test("forwards changeWindowDays and passes the new fields through", async () => {
    const { app, store } = appWithCalls();
    const res = await app.request("/metrics/readiness?changeWindowDays=7");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(() => ReadinessResultSchema.parse(body.data)).not.toThrow();
    expect(body.data.changeWindowDays).toBe(7);
    expect(body.data.repos).toEqual(SUMMARY.repos);
    const beta = body.data.repos[1];
    expect(beta.crons[0].cronOff).toBe("disabled");
    expect(beta.failingChecks[0].title).toBe("CI required");
    expect(beta.failingChecks[0].reason).toBe("no required status checks");
    expect(
      store.calls.filter((c) => c.method === "getReadinessSummary"),
    ).toEqual([
      { method: "getReadinessSummary", params: { changeWindowDays: 7 } },
    ]);
  });

  test("defaults the window to 30", async () => {
    const { app, store } = appWithCalls();
    const res = await app.request("/metrics/readiness");
    expect((await res.json()).data.changeWindowDays).toBe(30);
    expect(store.calls[0]?.params).toEqual({ changeWindowDays: 30 });
  });

  test("caches per window", async () => {
    const { app, store } = appWithCalls();
    await app.request("/metrics/readiness?changeWindowDays=7");
    await app.request("/metrics/readiness?changeWindowDays=7");
    await app.request("/metrics/readiness?changeWindowDays=90");
    expect(store.count("getReadinessSummary")).toBe(2);
  });

  for (const bad of ["3", "0", "abc", "-7", "7.5"]) {
    test(`unsupported window ${bad} → 400`, async () => {
      const { app, store } = appWithCalls();
      const res = await app.request(
        `/metrics/readiness?changeWindowDays=${bad}`,
      );
      expect(res.status).toBe(400);
      expect(store.count("getReadinessSummary")).toBe(0);
    });
  }
});

describe("GET /metrics/readiness/catalogue (RDY-15.2)", () => {
  test("passes the task-store catalogue through", async () => {
    const app = createMetricsApp(new Map(), noopAccountsClient, devAuthDeps);
    const res = await app.request("/metrics/readiness/catalogue");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(() => ReadinessCatalogueSchema.parse(body.data)).not.toThrow();
    expect(body.data).toEqual(CATALOGUE);
  });

  test("unauthenticated request → 401", async () => {
    const app = createMetricsApp(apiKeys, noopAccountsClient, {
      provider: makeProvider(),
      sessionSecret: "test-secret-test-secret-test-secret",
    });
    expect((await app.request("/metrics/readiness/catalogue")).status).toBe(
      401,
    );
  });

  test("is not served on the public surface", async () => {
    const app = createMetricsApp(new Map(), noopAccountsClient, devAuthDeps);
    expect(
      (await app.request("/public/metrics/readiness/catalogue")).status,
    ).toBe(404);
    const pub = createPublicMetricsApp(makeProvider());
    expect(
      (await pub.request("/public/metrics/readiness/catalogue")).status,
    ).toBe(404);
    expect((await pub.request("/metrics/readiness/catalogue")).status).toBe(
      404,
    );
  });

  test("a provider without catalogue support answers 501", async () => {
    const app = createMetricsApp(new Map(), noopAccountsClient, {
      provider: {
        query: async () => ({ columns: [], results: [], types: [] }),
      },
      sessionSecret: "",
      dashboardDevAuth: true,
    });
    expect((await app.request("/metrics/readiness/catalogue")).status).toBe(
      501,
    );
  });
});

describe("GET /metrics/readiness (RDY-5.1)", () => {
  test("200, body matches ReadinessResultSchema and mirrors the task-store summary", async () => {
    const app = createMetricsApp(new Map(), noopAccountsClient, devAuthDeps);
    const res = await app.request("/metrics/readiness");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(() => ReadinessResultSchema.parse(body.data)).not.toThrow();
    expect(body.data).toEqual(SUMMARY);
    const unowned = body.data.repos[1].failingChecks[1];
    expect(unowned.ownerRunning).toBe(false);
  });

  test("offline fixtures serve a non-empty summary", async () => {
    const app = createMetricsApp(new Map(), noopAccountsClient, {
      provider: createFixtureTaskStoreProvider(),
      sessionSecret: "",
      dashboardDevAuth: true,
    });
    const res = await app.request("/metrics/readiness");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(() => ReadinessResultSchema.parse(body.data)).not.toThrow();
    expect(body.data.repos.length).toBeGreaterThan(0);
    expect(body.data.trend).toHaveLength(12);
  });

  test("unauthenticated request → 401", async () => {
    const app = createMetricsApp(apiKeys, noopAccountsClient, {
      provider: makeProvider(),
      sessionSecret: "test-secret-test-secret-test-secret",
    });
    const res = await app.request("/metrics/readiness");
    expect(res.status).toBe(401);
  });

  test("there is no public variant: /public/metrics/readiness → 404", async () => {
    const app = createMetricsApp(new Map(), noopAccountsClient, devAuthDeps);
    const res = await app.request("/public/metrics/readiness");
    expect(res.status).toBe(404);
  });

  test("a provider without readiness support answers 501", async () => {
    const app = createMetricsApp(new Map(), noopAccountsClient, {
      provider: {
        query: async () => ({ columns: [], results: [], types: [] }),
      },
      sessionSecret: "",
      dashboardDevAuth: true,
    });
    expect((await app.request("/metrics/readiness")).status).toBe(501);
  });

  test("a provider failure surfaces as a handled error, not a crash", async () => {
    const app = createMetricsApp(new Map(), noopAccountsClient, {
      provider: {
        query: async () => ({ columns: [], results: [], types: [] }),
        readiness: async () => {
          throw new Error("boom");
        },
      },
      sessionSecret: "",
      dashboardDevAuth: true,
    });
    expect(
      (await app.request("/metrics/readiness")).status,
    ).toBeGreaterThanOrEqual(500);
  });
});
