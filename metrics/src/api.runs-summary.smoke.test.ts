/**
 * metrics/src/api.runs-summary.smoke.test.ts
 * Smoke: GET /metrics/runs/summary — the admin run summary (runs, cost,
 * tokens and duration by command, agent and day) passed through, account scope
 * from the picker, `repo` refused (cron runs carry no repo), a clean error
 * when the admin call fails, authenticated only. Real TaskStoreProvider over
 * recorded doubles.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import type {
  AdminMetricsClient,
  RunsSummary,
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

const AUTH = { headers: { Authorization: "Bearer sk_runs" } };

const GROUP = {
  runs: 4,
  costUsd: 2.5,
  tokens: {
    input: 10,
    output: 20,
    cacheRead: 30,
    cacheCreation: 40,
    total: 100,
  },
  durationMs: 1_200_000,
};

const SUMMARY: RunsSummary = {
  from: null,
  to: null,
  accountId: null,
  totals: GROUP,
  byCommand: [{ command: "shipwright-dev-task", ...GROUP }],
  byAgent: [{ agentId: "a1", ...GROUP }],
  byDay: [{ day: "2026-06-18", ...GROUP }],
};

type RunsParams =
  NonNullable<AdminMetricsClient["runsSummary"]> extends (p: infer P) => unknown
    ? P
    : never;

function makeApp(
  opts: { provider?: MetricsProvider; runs?: () => Promise<RunsSummary> } = {},
) {
  const calls: RunsParams[] = [];
  const recorded = new RecordedAdminMetricsClient(CRON_STATS);
  const admin: AdminMetricsClient = {
    cronRunTokenStats: () => recorded.cronRunTokenStats(),
    adherenceSummary: () => recorded.adherenceSummary(),
    runsSummary: async (params) => {
      calls.push(params);
      return opts.runs ? opts.runs() : SUMMARY;
    },
  };
  const provider =
    opts.provider ??
    new TaskStoreProvider(
      new RecordedTaskStoreClient([], [], []),
      admin,
      FixedClock("2026-06-20T12:00:00.000Z"),
    );
  const app = createMetricsApp(
    new Map([["sk_runs", { name: "svc", scope: "*" }]]),
    {
      ...makeAccountsClientMock(async () => []),
      listAccounts: async () => [{ id: "acct-9", name: "Nine" }],
    },
    { provider, sessionSecret: "runs-session-secret-32-bytes-min" },
  );
  return { app, calls };
}

describe("GET /metrics/runs/summary", () => {
  test("returns the per-command runs, cost, tokens and duration in the envelope", async () => {
    const { app } = makeApp();
    const res = await app.request("/metrics/runs/summary?preset=7d", AUTH);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.byCommand).toEqual([
      { command: "shipwright-dev-task", ...GROUP },
    ]);
    expect(body.data.byAgent[0].agentId).toBe("a1");
    expect(body.data.byDay[0].day).toBe("2026-06-18");
    expect(body.data.totals).toEqual(GROUP);
    expect(body.meta.dateRange).toBeDefined();
  });

  test("passes the resolved window to the admin call", async () => {
    const { app, calls } = makeApp();
    await app.request(
      "/metrics/runs/summary?from=2026-06-01&to=2026-06-03",
      AUTH,
    );
    expect(calls[0]?.from).toBe("2026-06-01T07:00:00.000Z");
    expect(calls[0]?.to).toBe("2026-06-04T06:59:59.999Z");
  });

  test("honours accountId: passes it to the admin call and echoes it in meta", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      "/metrics/runs/summary?preset=7d&accountId=acct-9",
      AUTH,
    );
    expect(res.status).toBe(200);
    expect(calls[0]?.accountId).toBe("acct-9");
    expect((await res.json()).meta.accountId).toBe("acct-9");
  });

  test("a repo filter is a 400: cron runs carry no repo", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      "/metrics/runs/summary?preset=7d&repo=a/x",
      AUTH,
    );
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("a half-open custom range is a 400", async () => {
    const { app } = makeApp();
    const res = await app.request(
      "/metrics/runs/summary?from=2026-06-01",
      AUTH,
    );
    expect(res.status).toBe(400);
  });

  test("an admin timeout is a 504 naming the timeout", async () => {
    const { app } = makeApp({
      runs: async () => {
        throw new AdminMetricsTimeoutError(8000, "/agents/all/x");
      },
    });
    const res = await app.request("/metrics/runs/summary?preset=30d", AUTH);
    expect(res.status).toBe(504);
    expect((await res.json()).error).toContain("timed out");
  });

  test("an admin error is a clean 502, no detail leaked", async () => {
    const { app } = makeApp({
      runs: async () => {
        throw new AdminMetricsClientError(500, "secret upstream detail");
      },
    });
    const res = await app.request("/metrics/runs/summary?preset=7d", AUTH);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "run summary not available" });
  });

  test("501 when the provider lacks the summary", async () => {
    const { app } = makeApp({ provider: { query: async () => ({}) as never } });
    expect((await app.request("/metrics/runs/summary", AUTH)).status).toBe(501);
  });

  test("rejects an unauthenticated request", async () => {
    const { app } = makeApp();
    expect((await app.request("/metrics/runs/summary")).status).toBe(401);
  });

  test("is absent from the public app", async () => {
    const pub = createPublicMetricsApp({ query: async () => ({}) as never });
    expect((await pub.request("/public/metrics/runs/summary")).status).toBe(
      404,
    );
  });
});
