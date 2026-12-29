/**
 * metrics/src/api.adherence-reads.smoke.test.ts
 * Smoke (readonly-mcp-server 6.4): the four adherence read routes under
 * /metrics/quality/adherence (trend, compare, skipped, runs) pass the admin
 * payloads through with the filters in meta, scope to the picker's account,
 * answer 502/504 like the summary route, are authenticated only and 404 while
 * the Quality tab is off. Real TaskStoreProvider over a fake admin client.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import type {
  AdherenceCompare,
  AdherenceItemRuns,
  AdherenceSkipped,
  AdherenceTrend,
  AdminMetricsClient,
} from "./lib/admin-metrics-client.ts";
import {
  AdminMetricsClientError,
  AdminMetricsTimeoutError,
} from "./lib/admin-metrics-client.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./providers/task-store-recorded.ts";

const ZERO_AGG = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
};
const CRON_STATS = {
  totals: ZERO_AGG,
  byAgent: [],
  byCron: [],
  byModel: [],
  daily: [],
  byCronModel: [],
  byPhase: [],
};

const AUTH = { headers: { Authorization: "Bearer sk_reads" } };

const TREND: AdherenceTrend = {
  from: null,
  to: null,
  accountId: null,
  bucket: "week",
  repo: null,
  agent: null,
  commands: [
    {
      command: "dev-task",
      buckets: [
        {
          bucketStart: "2026-06-15",
          runs: 4,
          adherentRuns: 3,
          notJudgedRuns: 0,
          rate: 0.75,
          steps: [],
        },
      ],
    },
  ],
};

const PERIOD = {
  from: "2026-06-13T07:00:00.000Z",
  to: "2026-06-20T06:59:59.999Z",
  runs: 30,
  adherentRuns: 24,
  notJudgedRuns: 0,
  rate: 0.8,
};

const COMPARE: AdherenceCompare = {
  command: "dev-task",
  accountId: null,
  repo: null,
  agent: null,
  minRuns: 20,
  enoughData: true,
  current: PERIOD,
  baseline: { ...PERIOD, adherentRuns: 27, rate: 0.9 },
  change: { rate: -0.1, runs: 0 },
  steps: [],
};

const SKIPPED: AdherenceSkipped = {
  from: null,
  to: null,
  accountId: null,
  command: null,
  repo: null,
  agent: null,
  total: 1,
  limit: 100,
  offset: 0,
  nextOffset: null,
  rows: [
    {
      command: "dev-task",
      runId: "run-1",
      startedAt: "2026-06-18T10:00:00.000Z",
      repo: "org/repo",
      prNumber: 7,
      stepNumber: "8.5",
      title: "Refresh docs",
      status: "skipped",
      reason: "no docs impact",
      reasonSource: "self-reported",
    },
  ],
};

const RUNS: AdherenceItemRuns = {
  itemId: "T-1.2",
  accountId: null,
  command: null,
  runs: [
    {
      runId: "run-1",
      command: "dev-task",
      startedAt: "2026-06-18T10:00:00.000Z",
      pr: { repo: "org/repo", number: 7 },
      state: "counted",
      steps: [{ stepNumber: "1", title: "Load the task", status: "ran" }],
    },
  ],
};

type Calls = {
  trend: Array<
    Parameters<NonNullable<AdminMetricsClient["adherenceTrend"]>>[0]
  >;
  compare: Array<
    Parameters<NonNullable<AdminMetricsClient["adherenceCompare"]>>[0]
  >;
  skipped: Array<
    Parameters<NonNullable<AdminMetricsClient["adherenceSkippedSteps"]>>[0]
  >;
  runs: Array<
    Parameters<NonNullable<AdminMetricsClient["adherenceItemRuns"]>>[0]
  >;
};

function makeApp(
  opts: {
    quality?: boolean;
    provider?: MetricsProvider;
    fail?: Error;
    omitReads?: boolean;
  } = {},
) {
  const calls: Calls = { trend: [], compare: [], skipped: [], runs: [] };
  const recorded = new RecordedAdminMetricsClient(CRON_STATS);
  const guard = <T>(v: T) => {
    if (opts.fail) throw opts.fail;
    return v;
  };
  const admin: AdminMetricsClient = {
    cronRunTokenStats: () => recorded.cronRunTokenStats(),
    adherenceSummary: () => recorded.adherenceSummary(),
    ...(opts.omitReads
      ? {}
      : {
          adherenceTrend: async (p) => {
            calls.trend.push(p);
            return guard(TREND);
          },
          adherenceCompare: async (p) => {
            calls.compare.push(p);
            return guard(COMPARE);
          },
          adherenceSkippedSteps: async (p) => {
            calls.skipped.push(p);
            return guard(SKIPPED);
          },
          adherenceItemRuns: async (p) => {
            calls.runs.push(p);
            return guard(RUNS);
          },
        }),
  };
  const provider =
    opts.provider ??
    new TaskStoreProvider(
      new RecordedTaskStoreClient([], [], []),
      admin,
      FixedClock("2026-06-20T12:00:00.000Z"),
    );
  const app = createMetricsApp(
    new Map([["sk_reads", { name: "svc", scope: "*" }]]),
    {
      ...makeAccountsClientMock(async () => []),
      listAccounts: async () => [{ id: "acct-9", name: "Nine" }],
    },
    {
      provider,
      sessionSecret: "adherence-reads-session-secret-32b",
      qualityTabEnabled: opts.quality ?? true,
    },
  );
  return { app, calls };
}

const BASE = "/metrics/quality/adherence";

describe("GET /metrics/quality/adherence/trend", () => {
  test("returns the admin payload with the applied filters in meta", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${BASE}/trend?preset=30d&repo=org/repo&command=dev-task&agent=a1&groupBy=day`,
      AUTH,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual(TREND);
    expect(body.meta.filters).toEqual({
      repo: ["org/repo"],
      command: "dev-task",
      agent: "a1",
    });
    expect(body.meta.dateRange).toBeDefined();
    expect(calls.trend[0]).toMatchObject({
      repo: "org/repo",
      command: "dev-task",
      agent: "a1",
      bucket: "day",
    });
  });

  test("passes the picker's account through", async () => {
    const { app, calls } = makeApp();
    await app.request(`${BASE}/trend?preset=7d&accountId=acct-9`, AUTH);
    expect(calls.trend[0]?.accountId).toBe("acct-9");
  });

  test("meta has no filters when none were sent", async () => {
    const { app } = makeApp();
    const body = await (
      await app.request(`${BASE}/trend?preset=7d`, AUTH)
    ).json();
    expect(body.meta.filters).toBeUndefined();
  });

  test("more than one repo is a 400", async () => {
    const { app } = makeApp();
    const res = await app.request(`${BASE}/trend?repo=a/x&repo=b/y`, AUTH);
    expect(res.status).toBe(400);
  });

  test("compare is a 400 on the trend route", async () => {
    const { app } = makeApp();
    const res = await app.request(`${BASE}/trend?compare=previous`, AUTH);
    expect(res.status).toBe(400);
  });

  test("a half-open custom range is a 400", async () => {
    const { app } = makeApp();
    expect(
      (await app.request(`${BASE}/trend?from=2026-06-01`, AUTH)).status,
    ).toBe(400);
  });
});

describe("GET /metrics/quality/adherence/compare", () => {
  test("returns the admin payload; baseline is the previous period in meta.compare", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${BASE}/compare?from=2026-06-08&to=2026-06-14&command=review&repo=org/repo`,
      AUTH,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual(COMPARE);
    expect(body.meta.filters).toEqual({
      repo: ["org/repo"],
      command: "review",
    });
    expect(body.meta.compare.mode).toBe("previous");
    expect(calls.compare[0]?.command).toBe("review");
    expect(calls.compare[0]?.baselineFrom).toBe("2026-06-01T07:00:00.000Z");
    expect(calls.compare[0]?.baselineTo).toBe("2026-06-08T06:59:59.999Z");
  });

  test("passes minRuns through", async () => {
    const { app, calls } = makeApp();
    await app.request(`${BASE}/compare?preset=7d&minRuns=5`, AUTH);
    expect(calls.compare[0]?.minRuns).toBe(5);
  });

  test("an unknown compare mode is a 400", async () => {
    const { app } = makeApp();
    expect(
      (await app.request(`${BASE}/compare?compare=next`, AUTH)).status,
    ).toBe(400);
  });
});

describe("GET /metrics/quality/adherence/skipped", () => {
  test("returns JSON rows for an API key", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${BASE}/skipped?preset=30d&command=dev-task&limit=50&offset=10`,
      AUTH,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json();
    expect(body.data.rows).toEqual(SKIPPED.rows);
    expect(body.meta.filters).toEqual({ command: "dev-task" });
    expect(calls.skipped[0]).toMatchObject({
      command: "dev-task",
      limit: 50,
      offset: 10,
    });
  });

  test("from equal to to reads that one day, and meta names it", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${BASE}/skipped?from=2026-06-09&to=2026-06-09`,
      AUTH,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.rows).toEqual(SKIPPED.rows);
    const day = {
      from: "2026-06-09T07:00:00.000Z",
      to: "2026-06-10T06:59:59.999Z",
    };
    expect(body.meta.dateRange).toEqual(day);
    expect(calls.skipped[0]).toMatchObject(day);
  });

  test("from after to is a 400", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${BASE}/skipped?from=2026-06-10&to=2026-06-09`,
      AUTH,
    );
    expect(res.status).toBe(400);
    expect(calls.skipped).toHaveLength(0);
  });

  test("the other adherence routes still reject equal dates", async () => {
    const { app } = makeApp();
    for (const path of ["trend?", "compare?", "runs?itemId=T-1&"]) {
      const res = await app.request(
        `${BASE}/${path}from=2026-06-09&to=2026-06-09`,
        AUTH,
      );
      expect([path, res.status]).toEqual([path, 400]);
    }
  });

  test("a limit above 1000 is a 400", async () => {
    const { app } = makeApp();
    expect((await app.request(`${BASE}/skipped?limit=1001`, AUTH)).status).toBe(
      400,
    );
  });
});

describe("GET /metrics/quality/adherence/runs", () => {
  test("returns every run on the item", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${BASE}/runs?itemId=T-1.2`, AUTH);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual(RUNS);
    expect(calls.runs[0]?.itemId).toBe("T-1.2");
    expect(calls.runs[0]?.from).toBeUndefined();
  });

  test("passes a stated range and command", async () => {
    const { app, calls } = makeApp();
    await app.request(
      `${BASE}/runs?itemId=T-1.2&preset=7d&command=patch`,
      AUTH,
    );
    expect(calls.runs[0]?.command).toBe("patch");
    expect(calls.runs[0]?.from).toBeDefined();
  });

  test("itemId is required", async () => {
    const { app } = makeApp();
    expect((await app.request(`${BASE}/runs`, AUTH)).status).toBe(400);
  });
});

describe("all four routes", () => {
  const paths = [
    `${BASE}/trend?preset=7d`,
    `${BASE}/compare?preset=7d`,
    `${BASE}/skipped?preset=7d`,
    `${BASE}/runs?itemId=T-1`,
  ];

  test("each route passes the picker's account through to the admin read", async () => {
    const { app, calls } = makeApp();
    for (const p of paths) {
      const res = await app.request(`${p}&accountId=acct-9`, AUTH);
      expect([p, res.status]).toEqual([p, 200]);
    }
    expect(calls.trend[0]?.accountId).toBe("acct-9");
    expect(calls.compare[0]?.accountId).toBe("acct-9");
    expect(calls.skipped[0]?.accountId).toBe("acct-9");
    expect(calls.runs[0]?.accountId).toBe("acct-9");
  });

  test("401 without credentials", async () => {
    const { app } = makeApp();
    for (const p of paths)
      expect([p, (await app.request(p)).status]).toEqual([p, 401]);
  });

  test("404 while the Quality tab is off", async () => {
    const { app } = makeApp({ quality: false });
    for (const p of paths)
      expect([p, (await app.request(p, AUTH)).status]).toEqual([p, 404]);
  });

  test("an admin error is a clean 502, no detail leaked", async () => {
    const { app } = makeApp({
      fail: new AdminMetricsClientError(500, "secret upstream detail"),
    });
    for (const p of paths) {
      const res = await app.request(p, AUTH);
      expect([p, res.status]).toEqual([p, 502]);
      expect(await res.json()).toEqual({ error: "adherence not available" });
    }
  });

  test("an admin timeout is a 504 naming the timeout", async () => {
    const { app } = makeApp({
      fail: new AdminMetricsTimeoutError(8000, "/agents/all/x"),
    });
    for (const p of paths) {
      const res = await app.request(p, AUTH);
      expect([p, res.status]).toEqual([p, 504]);
      expect((await res.json()).error).toContain("timed out");
    }
  });

  test("501 when the provider lacks the reads", async () => {
    const { app } = makeApp({ provider: { query: async () => ({}) as never } });
    for (const p of paths)
      expect([p, (await app.request(p, AUTH)).status]).toEqual([p, 501]);
  });

  test("an admin client without the reads is a 502", async () => {
    const { app } = makeApp({ omitReads: true });
    for (const p of paths)
      expect([p, (await app.request(p, AUTH)).status]).toEqual([p, 502]);
  });

  test("absent from the public app", async () => {
    const pub = createPublicMetricsApp({ query: async () => ({}) as never });
    for (const p of paths)
      expect((await pub.request(`/public${p}`)).status).toBe(404);
  });
});
