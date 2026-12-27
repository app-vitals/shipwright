/**
 * metrics/src/api.adherence.smoke.test.ts
 * Smoke (metrics-quality-tab 5.8): GET /metrics/quality/adherence — the admin
 * adherence summary passed through, account scope from the picker, a clean
 * "not available" error when the admin call fails, authenticated only, 404
 * while the Quality tab is off. Real TaskStoreProvider over recorded doubles.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import type {
  AdherenceSummary,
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
import { AdherenceResultSchema } from "./schemas.ts";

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

const AUTH = { headers: { Authorization: "Bearer sk_adherence" } };

const SUMMARY: AdherenceSummary = {
  from: null,
  to: null,
  accountId: null,
  commands: [
    {
      command: "dev-task",
      runs: 5,
      adherentRuns: 3,
      steps: [
        {
          stepNumber: "1",
          title: "Load the task",
          proofKind: "apiCall",
          followed: 4,
          skipped: 3,
          skippedWithReason: 2,
          skippedNoReason: 1,
          skippedNoReasonGiven: 1,
          skippedNotRecorded: 0,
          skippedWithReasonBySource: { "self-reported": 2 },
          unmeasured: 0,
        },
      ],
    },
  ],
};

type AdherenceParams = Parameters<AdminMetricsClient["adherenceSummary"]>[0];

function makeApp(
  opts: {
    quality?: boolean;
    provider?: MetricsProvider;
    adherence?: () => Promise<AdherenceSummary>;
  } = {},
) {
  const calls: AdherenceParams[] = [];
  const recorded = new RecordedAdminMetricsClient(CRON_STATS, SUMMARY);
  const admin: AdminMetricsClient = {
    cronRunTokenStats: () => recorded.cronRunTokenStats(),
    adherenceSummary: async (params) => {
      calls.push(params);
      return opts.adherence ? opts.adherence() : recorded.adherenceSummary();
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
    new Map([["sk_adherence", { name: "svc", scope: "*" }]]),
    {
      ...makeAccountsClientMock(async () => []),
      listAccounts: async () => [{ id: "acct-9", name: "Nine" }],
    },
    {
      provider,
      sessionSecret: "adherence-session-secret-32-bytes",
      qualityTabEnabled: opts.quality ?? true,
    },
  );
  return { app, calls };
}

describe("GET /metrics/quality/adherence", () => {
  test("returns the admin summary in the response envelope", async () => {
    const { app } = makeApp();
    const res = await app.request("/metrics/quality/adherence?preset=7d", AUTH);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual(SUMMARY);
    expect(body.meta.dateRange).toBeDefined();
  });

  test("passes a summary without the no-reason split through", async () => {
    const older: AdherenceSummary = {
      ...SUMMARY,
      commands: [
        {
          ...SUMMARY.commands[0],
          steps: SUMMARY.commands[0].steps.map(
            ({ skippedNoReasonGiven, skippedNotRecorded, ...step }) => step,
          ),
        },
      ],
    };
    const { app } = makeApp({ adherence: async () => older });
    const res = await app.request("/metrics/quality/adherence?preset=7d", AUTH);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual(older);
    expect(AdherenceResultSchema.parse(older)).toEqual(older);
  });

  test("the response schema documents the no-reason split", () => {
    expect(AdherenceResultSchema.parse(SUMMARY)).toEqual(SUMMARY);
  });

  test("passes the not-judged count through", async () => {
    const withCount: AdherenceSummary = {
      ...SUMMARY,
      commands: [{ ...SUMMARY.commands[0], notJudgedRuns: 2 }],
    };
    const { app } = makeApp({ adherence: async () => withCount });
    const res = await app.request("/metrics/quality/adherence?preset=7d", AUTH);
    expect(res.status).toBe(200);
    expect((await res.json()).data.commands[0].notJudgedRuns).toBe(2);
  });

  test("the panel explains the not-judged count for both causes", async () => {
    const js = await Bun.file(
      new URL("./dashboard/app.js", import.meta.url),
    ).text();
    expect(js).toContain(
      "run did not finish, or the reviewer list at the time is not known",
    );
  });

  test("answers the 7-, 30- and 90-day presets from the recorded admin response", async () => {
    const { app, calls } = makeApp();
    for (const preset of ["7d", "30d", "90d"]) {
      const res = await app.request(
        `/metrics/quality/adherence?preset=${preset}`,
        AUTH,
      );
      expect([preset, res.status]).toEqual([preset, 200]);
      expect((await res.json()).data).toEqual(SUMMARY);
    }
    const span = (i: number) =>
      Date.parse(calls[i]?.to as string) - Date.parse(calls[i]?.from as string);
    expect(Math.round(span(0) / 86_400_000)).toBe(7);
    expect(Math.round(span(1) / 86_400_000)).toBe(30);
    expect(Math.round(span(2) / 86_400_000)).toBe(90);
  });

  test("an admin timeout is a 504 whose error names the timeout, not a dropped connection", async () => {
    const { app } = makeApp({
      adherence: async () => {
        throw new AdminMetricsTimeoutError(8000, "/agents/all/x");
      },
    });
    const res = await app.request(
      "/metrics/quality/adherence?preset=30d",
      AUTH,
    );
    expect(res.status).toBe(504);
    const body = await res.json();
    expect(body.error).toContain("timed out");
    expect(JSON.stringify(body)).not.toContain("socket");
  });

  test("passes the resolved window to the admin call", async () => {
    const { app, calls } = makeApp();
    await app.request(
      "/metrics/quality/adherence?from=2026-06-01&to=2026-06-03",
      AUTH,
    );
    expect(calls[0]?.from).toBe("2026-06-01T07:00:00.000Z");
    expect(calls[0]?.to).toBe("2026-06-04T06:59:59.999Z");
  });

  test("passes the picker's account through as accountId", async () => {
    const { app, calls } = makeApp();
    await app.request(
      "/metrics/quality/adherence?preset=7d&accountId=acct-9",
      AUTH,
    );
    expect(calls[0]?.accountId).toBe("acct-9");
  });

  test("an admin error is a clean 502 'not available', no detail leaked", async () => {
    const { app } = makeApp({
      adherence: async () => {
        throw new AdminMetricsClientError(500, "secret upstream detail");
      },
    });
    const res = await app.request("/metrics/quality/adherence?preset=7d", AUTH);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: "adherence not available" });
  });

  test("a half-open custom range is a 400", async () => {
    const { app } = makeApp();
    const res = await app.request(
      "/metrics/quality/adherence?from=2026-06-01",
      AUTH,
    );
    expect(res.status).toBe(400);
  });

  test("501 when the provider lacks the summary", async () => {
    const { app } = makeApp({ provider: { query: async () => ({}) as never } });
    expect((await app.request("/metrics/quality/adherence", AUTH)).status).toBe(
      501,
    );
  });

  test("404 while the Quality tab is off", async () => {
    const { app } = makeApp({ quality: false });
    expect((await app.request("/metrics/quality/adherence", AUTH)).status).toBe(
      404,
    );
  });

  test("is absent from the public app", async () => {
    const pub = createPublicMetricsApp({ query: async () => ({}) as never });
    expect(
      (await pub.request("/public/metrics/quality/adherence")).status,
    ).toBe(404);
  });
});
