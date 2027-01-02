/**
 * metrics/src/api.compare.smoke.test.ts
 * Smoke: `compare=previous` and `groupBy` through app.request(). A recording
 * provider double proves the second, shifted provider call and the merge in
 * the route; the offline fixture provider proves every route either serves the
 * parameter or answers 400 in the repo filter's style.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import { resolveDateRangeForMeta } from "./formatters.ts";
import { previousPeriod } from "./lib/compare.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type {
  MetricQuery,
  MetricsProvider,
  PerfectPrMetrics,
  QueryDateRange,
} from "./metrics-provider.ts";

function makeApp(provider: MetricsProvider) {
  return createMetricsApp(
    new Map(),
    {
      ...makeAccountsClientMock(async () => []),
      listAccounts: async () => [{ id: "acc-a", name: "A" }],
    },
    {
      provider,
      sessionSecret: "",
      dashboardDevAuth: true,
      qualityTabEnabled: true,
    },
  );
}

const SUMMARY_COLUMNS = [
  "tasks_completed",
  "tasks_blocked",
  "ci_gates_total",
  "ci_first_pass",
  "merged_prs_total",
  "shipwright_prs_merged",
];

/** First call (current period) then second call (previous period). */
function summaryProvider(
  current: number[],
  previous: number[],
  seen: MetricQuery[] = [],
): MetricsProvider {
  return {
    query: async (q) => {
      seen.push(q);
      const row = seen.length === 1 ? current : previous;
      return { columns: SUMMARY_COLUMNS, results: [row], types: [] } as never;
    },
  };
}

const laDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-CA", {
    timeZone: "America/Los_Angeles",
  });

describe("GET /metrics/summary?compare=previous", () => {
  test("returns both periods, the change per figure and the comparison period in meta", async () => {
    const seen: MetricQuery[] = [];
    const app = makeApp(
      summaryProvider([10, 2, 8, 6, 20, 5], [8, 0, 10, 5, 0, 5], seen),
    );
    const res = await app.request(
      "/metrics/summary?preset=7d&compare=previous",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Record<string, unknown> & {
        previous: Record<string, unknown>;
        change: Record<string, { absolute: number | null; relative?: number }>;
      };
      meta: {
        dateRange: { from: string; to: string };
        compare: {
          mode: string;
          current: { from: string; to: string };
          previous: { from: string; to: string };
        };
      };
    };

    expect(body.data.tasksCompleted).toBe(10);
    expect(body.data.previous.tasksCompleted).toBe(8);
    expect(body.data.change.tasksCompleted).toEqual({
      absolute: 2,
      relative: 25,
    });
    // base zero: absolute only, no relative
    expect(body.data.change.tasksBlocked).toEqual({ absolute: 2 });
    expect("relative" in body.data.change.tasksBlocked).toBe(false);
    // rates: 75% now vs 50% before
    expect(body.data.ciFirstPassRate).toBe(75);
    expect(body.data.previous.ciFirstPassRate).toBe(50);
    expect(body.data.change.ciFirstPassRate).toEqual({
      absolute: 25,
      relative: 50,
    });
    // a figure that is null on one side (no merged PRs before) has no computable change
    expect(body.data.change.shipwrightShare).toEqual({ absolute: null });
    // the range-independent and non-numeric figures are not compared
    expect(body.data.change.complexityDist).toBeUndefined();
    expect(body.data.change.noCoverageRepos).toBeUndefined();
    // a live snapshot that ignores the range would always show no change
    expect(body.data.change.waitingOnPersonCount).toBeUndefined();
    expect(body.data.change.shipwrightPrsMerged7d).toBeUndefined();

    // second provider call is shifted by exactly one period length
    expect(seen).toHaveLength(2);
    const cur = resolveDateRangeForMeta("7d", undefined, undefined);
    const prev = previousPeriod(laDay(cur.from), laDay(cur.to));
    expect(seen[0]?.kind).toBe("summary");
    expect(seen[1]).toMatchObject({ kind: "summary", range: prev });
    expect(prev.to < laDay(cur.from)).toBe(true);

    expect(body.meta.compare.mode).toBe("previous");
    expect(body.meta.compare.current).toEqual({
      from: body.meta.dateRange.from,
      to: body.meta.dateRange.to,
    });
    expect(laDay(body.meta.compare.previous.from)).toBe(prev.from);
    expect(laDay(body.meta.compare.previous.to)).toBe(prev.to);
  });

  test("a custom range shifts to the equal-length range before it", async () => {
    const seen: MetricQuery[] = [];
    const app = makeApp(
      summaryProvider([1, 0, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0], seen),
    );
    const res = await app.request(
      "/metrics/summary?from=2026-12-01&to=2026-12-10&compare=previous",
    );
    expect(res.status).toBe(200);
    expect(seen[1]?.range).toEqual({ from: "2026-11-21", to: "2026-11-30" });
  });

  test("the repo filter and the account selection reach both periods' calls", async () => {
    const seen: MetricQuery[] = [];
    const app = makeApp(
      summaryProvider([1, 0, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0], seen),
    );
    const res = await app.request(
      "/metrics/summary?preset=7d&compare=previous&repo=a/x&accountId=acc-a",
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    for (const q of seen) {
      expect(q.repos).toEqual(["a/x"]);
      expect(q.account).toBe("acc-a");
    }
    expect(seen[0]?.range).not.toEqual(seen[1]?.range);
  });

  test("without compare nothing changes: one call, no previous, change or meta.compare", async () => {
    const seen: MetricQuery[] = [];
    const app = makeApp(summaryProvider([1, 0, 0, 0, 0, 0], [], seen));
    const res = await app.request("/metrics/summary?preset=7d");
    const body = (await res.json()) as {
      data: Record<string, unknown>;
      meta: Record<string, unknown>;
    };
    expect(seen).toHaveLength(1);
    expect(body.data.previous).toBeUndefined();
    expect(body.data.change).toBeUndefined();
    expect(body.meta.compare).toBeUndefined();
  });

  test("a second-call failure is a 500, not a half answer", async () => {
    let n = 0;
    const app = makeApp({
      query: async () => {
        if (++n === 2) throw new Error("boom");
        return {
          columns: SUMMARY_COLUMNS,
          results: [[1, 0, 0, 0, 0, 0]],
          types: [],
        } as never;
      },
    });
    const res = await app.request(
      "/metrics/summary?preset=7d&compare=previous",
    );
    expect(res.status).toBe(500);
  });

  test("an unknown compare value is a 400", async () => {
    const app = makeApp(summaryProvider([], []));
    const res = await app.request("/metrics/summary?preset=7d&compare=next");
    expect(res.status).toBe(400);
  });
});

describe("GET /metrics/merged-prs?compare=previous", () => {
  test("compares totals and repos against the shifted period, including a repo only in the previous one", async () => {
    const seen: MetricQuery[] = [];
    const columns = ["repo", "origin", "period", "count"];
    const app = makeApp({
      query: async (q) => {
        seen.push(q);
        const results =
          seen.length === 1
            ? [["a/x", "shipwright", "2026-12-14", 3]]
            : [
                ["a/x", "shipwright", "2026-12-07", 1],
                ["b/y", "ci", "2026-12-07", 1],
              ];
        return { columns, results, types: [] } as never;
      },
    });
    const res = await app.request(
      "/metrics/merged-prs?preset=7d&groupBy=week&compare=previous",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        previous: { repos: { repo: string }[] };
        change: {
          total: { absolute: number; relative?: number };
          byOrigin: Record<string, { absolute: number; relative?: number }>;
          repos: {
            repo: string;
            total: { absolute: number; relative?: number };
          }[];
        };
      };
    };

    expect(seen).toHaveLength(2);
    const cur = resolveDateRangeForMeta("7d", undefined, undefined);
    const prev = previousPeriod(laDay(cur.from), laDay(cur.to));
    expect(seen[1]).toMatchObject({ kind: "mergedPrsByRepo", range: prev });

    expect(body.data.previous.repos.map((r) => r.repo).sort()).toEqual([
      "a/x",
      "b/y",
    ]);
    expect(body.data.change.total).toEqual({ absolute: 1, relative: 50 });
    expect(body.data.change.byOrigin.shipwright).toEqual({
      absolute: 2,
      relative: 200,
    });
    expect(body.data.change.byOrigin.ci).toEqual({
      absolute: -1,
      relative: -100,
    });
    expect(body.data.change.repos).toEqual([
      { repo: "a/x", total: { absolute: 2, relative: 200 } },
      { repo: "b/y", total: { absolute: -1, relative: -100 } },
    ]);
  });

  test("the repo filter and the account selection reach both periods' calls", async () => {
    const seen: MetricQuery[] = [];
    const app = makeApp({
      query: async (q) => {
        seen.push(q);
        return {
          columns: ["repo", "origin", "period", "count"],
          results: [["a/x", "shipwright", "2026-12-14", 1]],
          types: [],
        } as never;
      },
    });
    const res = await app.request(
      "/metrics/merged-prs?preset=7d&groupBy=week&compare=previous&repo=a/x&accountId=acc-a",
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    for (const q of seen) {
      expect(q.repos).toEqual(["a/x"]);
      expect(q.account).toBe("acc-a");
    }
    expect(seen[0]?.range).not.toEqual(seen[1]?.range);
  });
});

describe("GET /metrics/quality/perfect-pr compare and groupBy", () => {
  const result = (
    perfect: number,
    missed: number,
    extra: { blank?: number; closed?: number; strictPerfect?: number } = {},
  ): PerfectPrMetrics => ({
    from: "x",
    to: "y",
    headline: {
      perfect,
      missed,
      final: perfect + missed,
      rate: perfect + missed ? perfect / (perfect + missed) : null,
    },
    parts: {
      commits: { pass: 0, miss: 0, unknown: 0, rate: null },
      ci: { pass: 0, miss: 0, unknown: 0, rate: null },
      review: { pass: 0, miss: 0, unknown: 0, rate: null },
    },
    blank: extra.blank ?? 0,
    closedWithoutMerge: extra.closed ?? 0,
    strict: {
      perfect: extra.strictPerfect ?? 0,
      known: 4,
      rate: (extra.strictPerfect ?? 0) / 4,
    },
    trend: { groupBy: "week", weeks: [], releases: [] },
    meta: { generatedAt: "2026-12-18T00:00:00.000Z" },
  });

  test("compares headline figures against the shifted period", async () => {
    const ranges: QueryDateRange[] = [];
    const groups: unknown[] = [];
    const app = makeApp({
      query: async () => ({ columns: [], results: [], types: [] }) as never,
      perfectPr: async (_s, range, groupBy) => {
        ranges.push(range);
        groups.push(groupBy);
        return ranges.length === 1
          ? result(6, 2, { blank: 3, closed: 1, strictPerfect: 2 })
          : result(2, 2, { blank: 1, closed: 0, strictPerfect: 1 });
      },
    });
    const res = await app.request(
      "/metrics/quality/perfect-pr?preset=7d&compare=previous&groupBy=day",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      headline: { perfect: number };
      previous: { headline: { perfect: number } };
      change: {
        headline: Record<string, { absolute: number; relative?: number }>;
        blank: { absolute: number; relative?: number };
        closedWithoutMerge: { absolute: number; relative?: number };
        strict: Record<string, { absolute: number; relative?: number }>;
      };
      meta: {
        compare: { mode: string; previous: { from: string; to: string } };
      };
    };
    expect(body.headline.perfect).toBe(6);
    expect(body.previous.headline.perfect).toBe(2);
    expect(body.change.headline.perfect).toEqual({
      absolute: 4,
      relative: 200,
    });
    expect(body.change.headline.rate?.absolute).toBe(0.25);
    expect(body.meta.compare.mode).toBe("previous");
    expect(body.change.blank).toEqual({ absolute: 2, relative: 200 });
    expect(body.change.closedWithoutMerge).toEqual({ absolute: 1 });
    expect(body.change.strict).toEqual({
      perfect: { absolute: 1, relative: 100 },
      known: { absolute: 0, relative: 0 },
      rate: { absolute: 0.25, relative: 100 },
    });

    expect(ranges).toHaveLength(2);
    const cur = resolveDateRangeForMeta("7d", undefined, undefined);
    const prev = previousPeriod(laDay(cur.from), laDay(cur.to));
    expect(ranges[1]).toEqual(prev);
    expect(laDay(body.meta.compare.previous.from)).toBe(prev.from);
    expect(laDay(body.meta.compare.previous.to)).toBe(prev.to);
    expect(groups).toEqual(["day", "day"]);
  });

  test("the repo filter and the account selection reach both periods' calls", async () => {
    const calls: { account: unknown; repos: unknown }[] = [];
    const app = makeApp({
      query: async () => ({ columns: [], results: [], types: [] }) as never,
      perfectPr: async (scope) => {
        calls.push({ account: scope.account, repos: scope.repos });
        return result(1, 1);
      },
    });
    const res = await app.request(
      "/metrics/quality/perfect-pr?preset=7d&compare=previous&repo=a/x&accountId=acc-a",
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      { account: "acc-a", repos: ["a/x"] },
      { account: "acc-a", repos: ["a/x"] },
    ]);
  });

  test("groupBy defaults to week when absent", async () => {
    const groups: unknown[] = [];
    const app = makeApp({
      query: async () => ({ columns: [], results: [], types: [] }) as never,
      perfectPr: async (_s, _r, groupBy) => {
        groups.push(groupBy);
        return result(0, 0);
      },
    });
    await app.request("/metrics/quality/perfect-pr?preset=7d");
    expect(groups).toEqual(["week"]);
  });

  test("hour is not a perfect-PR grouping", async () => {
    const app = makeApp(createFixtureTaskStoreProvider());
    const res = await app.request(
      "/metrics/quality/perfect-pr?preset=7d&groupBy=hour",
    );
    expect(res.status).toBe(400);
  });
});

describe("compare and groupBy with the fixture provider", () => {
  const app = () => makeApp(createFixtureTaskStoreProvider());
  const COMPARE_OK = [
    "/metrics/summary",
    "/metrics/merged-prs?groupBy=week",
    "/metrics/quality/perfect-pr",
  ];
  const GROUPBY_OK = [
    "/metrics/trends",
    "/metrics/merged-prs",
    "/metrics/quality/perfect-pr",
  ];
  const ALL = [
    "/metrics/summary",
    "/metrics/trends",
    "/metrics/features",
    "/metrics/merged-prs?groupBy=week",
    "/metrics/coverage",
    "/metrics/pr-outcomes",
    "/metrics/system-crons",
    "/metrics/readiness",
    "/metrics/readiness/catalogue",
    "/metrics/quality/plan",
    "/metrics/quality/stages",
    "/metrics/quality/perfect-pr",
    "/metrics/quality/adherence",
    "/metrics/quality/sibling-usefulness",
    "/metrics/quality/reviewers",
    "/metrics/quality/blocks",
  ];
  const withParam = (path: string, kv: string) =>
    `${path}${path.includes("?") ? "&" : "?"}${kv}`;

  for (const path of ALL) {
    const bare = path.split("?")[0] as string;
    const comparable = COMPARE_OK.some((p) => p.split("?")[0] === bare);
    test(`${bare} ${comparable ? "serves" : "rejects"} compare=previous`, async () => {
      const res = await app().request(
        withParam(`${path}`, "preset=7d&compare=previous"),
      );
      if (comparable) {
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          meta?: { compare?: { mode: string } };
        };
        expect(body.meta?.compare?.mode).toBe("previous");
      } else {
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe(
          `${bare} has no rate or count to compare; the compare parameter is not supported on this route`,
        );
      }
    });

    const trended = GROUPBY_OK.some((p) => p.split("?")[0] === bare);
    test(`${bare} ${trended ? "serves" : "rejects"} groupBy=day`, async () => {
      const res = await app().request(
        withParam(path.replace("?groupBy=week", ""), "preset=7d&groupBy=day"),
      );
      if (trended) {
        expect(res.status).toBe(200);
      } else {
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe(
          `${bare} has no trend; the groupBy parameter is not supported on this route`,
        );
      }
    });
  }

  test("groupBy=week trend buckets are Mondays", async () => {
    const res = await app().request("/metrics/trends?preset=90d&groupBy=week");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { rows: { period: string }[] } };
    expect(body.data.rows.length).toBeGreaterThan(0);
    for (const r of body.data.rows) {
      expect(new Date(`${r.period}T00:00:00Z`).getUTCDay()).toBe(1);
    }
  });

  test("perfect-pr groupBy=week buckets are Mondays and groupBy=day are consecutive days", async () => {
    const week = (await (
      await app().request("/metrics/quality/perfect-pr?preset=30d&groupBy=week")
    ).json()) as { trend: { groupBy: string; weeks: { week: string }[] } };
    expect(week.trend.groupBy).toBe("week");
    for (const w of week.trend.weeks) {
      expect(new Date(`${w.week}T00:00:00Z`).getUTCDay()).toBe(1);
    }
    const day = (await (
      await app().request("/metrics/quality/perfect-pr?preset=7d&groupBy=day")
    ).json()) as { trend: { groupBy: string; weeks: { week: string }[] } };
    expect(day.trend.groupBy).toBe("day");
    expect(day.trend.weeks).toHaveLength(7);
  });

  test("perfect-pr groupBy=day reaches a repo-filtered view", async () => {
    const res = await app().request(
      "/metrics/quality/perfect-pr?preset=7d&groupBy=day&repo=org/alpha",
    );
    expect(res.status).toBe(200);
    const day = (await res.json()) as {
      trend: { groupBy: string; weeks: { week: string }[] };
    };
    expect(day.trend.groupBy).toBe("day");
    expect(day.trend.weeks).toHaveLength(7);
  });

  test("compare on the public surface is served only where the route supports it", async () => {
    // public mounts reuse the shared handlers; summary supports compare there too
    const { createPublicMetricsApp } = await import("./api.ts");
    const pub = createPublicMetricsApp(createFixtureTaskStoreProvider());
    const ok = await pub.request(
      "/public/metrics/summary?preset=7d&compare=previous",
    );
    expect(ok.status).toBe(200);
    const bad = await pub.request(
      "/public/metrics/features?preset=7d&compare=previous",
    );
    expect(bad.status).toBe(400);
  });
});
