/**
 * metrics/src/providers/task-store-provider.unit.test.ts
 * Unit: pure grouping/aggregation logic in TaskStoreProvider (merged PRs by
 * repo, commit counts, shipped-status counts).
 */

import { describe, expect, test } from "bun:test";
import type { PrRecord, TaskRecord } from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import {
  avgPositiveCycleHours,
  hourBucket,
  simplifyCategoryTotals,
  TaskStoreProvider,
} from "./task-store-provider.ts";
import {
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

const CLOCK = FixedClock("2026-06-10T12:00:00.000Z");
const RANGE = { from: "2026-06-01", to: "2026-06-07" } as const;

const ZERO_AGG = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
};
const EMPTY_CRON_STATS = {
  totals: ZERO_AGG,
  byAgent: [],
  byCron: [],
  byModel: [],
  daily: [],
  byCronModel: [],
  byPhase: [],
};

function colIndex(t: { columns: string[] }, name: string): number {
  return t.columns.indexOf(name);
}

function buildProvider(tasks: TaskRecord[], prs: PrRecord[]) {
  const taskStore = new RecordedTaskStoreClient(tasks, prs);
  const admin = new RecordedAdminMetricsClient(EMPTY_CRON_STATS);
  return new TaskStoreProvider(taskStore, admin, CLOCK);
}

describe("TaskStoreProvider.mergedPrsByRepo (unit) — repo × origin × bucket grouping", () => {
  const RANGE_WIDE = { from: "2026-05-25", to: "2026-06-15" } as const;

  function buildPrs(): PrRecord[] {
    return [
      {
        id: "pr-1",
        repo: "org/alpha",
        state: "merged",
        origin: "shipwright",
        mergedAt: "2026-06-01T12:00:00.000Z", // Monday
      },
      {
        id: "pr-2",
        repo: "org/alpha",
        state: "merged",
        origin: "ci",
        mergedAt: "2026-06-02T12:00:00.000Z", // Tuesday — same ISO week as pr-1
      },
      {
        id: "pr-3",
        repo: "org/alpha",
        state: "merged",
        origin: "dependency_bot",
        mergedAt: "2026-06-09T12:00:00.000Z", // Tuesday, next week
      },
      {
        id: "pr-4",
        repo: "org/beta",
        state: "merged",
        origin: "human",
        mergedAt: "2026-06-01T12:00:00.000Z",
      },
      {
        id: "pr-5",
        repo: "org/beta",
        state: "merged",
        origin: null, // no stamped origin → unknown bucket
        mergedAt: "2026-06-02T12:00:00.000Z",
      },
      {
        id: "pr-6",
        repo: "org/beta",
        state: "open", // excluded — not merged, despite carrying a mergedAt-shaped value
        origin: "shipwright",
        mergedAt: "2026-06-03T12:00:00.000Z",
      },
      {
        id: "pr-7",
        repo: "org/alpha",
        state: "closed", // excluded — not merged
        origin: "human",
        mergedAt: "2026-06-04T12:00:00.000Z",
      },
    ];
  }

  function totalsByRepoOrigin(t: {
    columns: string[];
    results: unknown[][];
  }): Map<string, number> {
    const totals = new Map<string, number>();
    for (const row of t.results) {
      const repo = String(row[colIndex(t, "repo")]);
      const origin = String(row[colIndex(t, "origin")]);
      const count = Number(row[colIndex(t, "count")]);
      const key = `${repo}:${origin}`;
      totals.set(key, (totals.get(key) ?? 0) + count);
    }
    return totals;
  }

  test("groupBy=day: exact repo×origin totals; null origin → unknown; open/closed excluded", async () => {
    const provider = buildProvider([], buildPrs());
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: RANGE_WIDE,
      groupBy: "day",
    });

    expect(t.columns).toEqual([
      "repo",
      "origin",
      "period",
      "count",
      "commitSum",
      "qualifyingCount",
      "docsRefreshSum",
      "reviewPatchSum",
      "ciFixSum",
      "implementationSum",
    ]);

    const totals = totalsByRepoOrigin(t);
    expect(totals.get("org/alpha:shipwright")).toBe(1);
    expect(totals.get("org/alpha:ci")).toBe(1);
    expect(totals.get("org/alpha:dependency_bot")).toBe(1);
    expect(totals.get("org/beta:human")).toBe(1);
    expect(totals.get("org/beta:unknown")).toBe(1);
    // Excluded (state !== merged) rows contribute nothing.
    expect(totals.get("org/beta:shipwright")).toBeUndefined();
    expect(totals.get("org/alpha:human")).toBeUndefined();
    expect(totals.size).toBe(5);

    // Three distinct calendar-day buckets: 06-01, 06-02, 06-09.
    const periods = new Set(t.results.map((r) => r[colIndex(t, "period")]));
    expect(periods).toEqual(
      new Set(["2026-06-01", "2026-06-02", "2026-06-09"]),
    );

    const alphaShipwright = t.results.find(
      (r) =>
        r[colIndex(t, "repo")] === "org/alpha" &&
        r[colIndex(t, "origin")] === "shipwright",
    );
    expect(alphaShipwright?.[colIndex(t, "period")]).toBe("2026-06-01");
    expect(alphaShipwright?.[colIndex(t, "count")]).toBe(1);
  });

  test("groupBy=week: same-week rows collapse into one bucket; a following week stays separate", async () => {
    const provider = buildProvider([], buildPrs());
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: RANGE_WIDE,
      groupBy: "week",
    });

    const totals = totalsByRepoOrigin(t);
    expect(totals.get("org/alpha:shipwright")).toBe(1);
    expect(totals.get("org/alpha:ci")).toBe(1);
    expect(totals.get("org/alpha:dependency_bot")).toBe(1);
    expect(totals.get("org/beta:human")).toBe(1);
    expect(totals.get("org/beta:unknown")).toBe(1);
    expect(totals.size).toBe(5);

    const alphaShipwright = t.results.find(
      (r) =>
        r[colIndex(t, "repo")] === "org/alpha" &&
        r[colIndex(t, "origin")] === "shipwright",
    );
    const alphaCi = t.results.find(
      (r) =>
        r[colIndex(t, "repo")] === "org/alpha" &&
        r[colIndex(t, "origin")] === "ci",
    );
    const alphaDepBot = t.results.find(
      (r) =>
        r[colIndex(t, "repo")] === "org/alpha" &&
        r[colIndex(t, "origin")] === "dependency_bot",
    );

    // pr-1 (06-01, Mon) and pr-2 (06-02, Tue) fall in the same Monday-anchored
    // week bucket; pr-3 (06-09, the following Tuesday) falls in the next one.
    expect(alphaShipwright?.[colIndex(t, "period")]).toBe("2026-06-01");
    expect(alphaCi?.[colIndex(t, "period")]).toBe("2026-06-01");
    expect(alphaDepBot?.[colIndex(t, "period")]).toBe("2026-06-08");

    const periods = new Set(t.results.map((r) => r[colIndex(t, "period")]));
    expect(periods).toEqual(new Set(["2026-06-01", "2026-06-08"]));
  });
});

// ─── mergedPrsByRepo commit-count aggregation (CPP-1.3) ────────────────────

describe("TaskStoreProvider.mergedPrsByRepo (unit) — commit-count aggregation", () => {
  const RANGE_WIDE = { from: "2026-05-25", to: "2026-06-15" } as const;

  function rowFor(
    t: { columns: string[]; results: unknown[][] },
    repo: string,
    origin: string,
  ): unknown[] | undefined {
    return t.results.find(
      (r) =>
        r[colIndex(t, "repo")] === repo && r[colIndex(t, "origin")] === origin,
    );
  }

  test("sums commitCount + breakdown fields only for origin:shipwright rows with non-null commitCount", async () => {
    const prs: PrRecord[] = [
      {
        id: "pr-1",
        repo: "org/alpha",
        state: "merged",
        origin: "shipwright",
        mergedAt: "2026-06-01T12:00:00.000Z",
        commitCount: 3,
        commitsDocsRefresh: 1,
        commitsReviewPatch: 1,
        commitsCiFix: 0,
        commitsImplementation: 1,
      },
      {
        id: "pr-2",
        repo: "org/alpha",
        state: "merged",
        origin: "shipwright",
        mergedAt: "2026-06-02T12:00:00.000Z",
        commitCount: 5,
        commitsDocsRefresh: 0,
        commitsReviewPatch: 2,
        commitsCiFix: 1,
        commitsImplementation: 2,
      },
      {
        // Non-shipwright origin — must NOT contribute to the commit sums even
        // though it carries a non-null commitCount.
        id: "pr-3",
        repo: "org/alpha",
        state: "merged",
        origin: "ci",
        mergedAt: "2026-06-01T12:00:00.000Z",
        commitCount: 100,
        commitsDocsRefresh: 100,
        commitsReviewPatch: 100,
        commitsCiFix: 100,
        commitsImplementation: 100,
      },
      {
        // shipwright origin but null commitCount — must NOT contribute or
        // count toward qualifyingCount.
        id: "pr-4",
        repo: "org/alpha",
        state: "merged",
        origin: "shipwright",
        mergedAt: "2026-06-01T12:00:00.000Z",
        commitCount: null,
      },
    ];

    const provider = buildProvider([], prs);
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: RANGE_WIDE,
      groupBy: "week",
    });

    const shipwrightRow = rowFor(t, "org/alpha", "shipwright");
    expect(shipwrightRow?.[colIndex(t, "count")]).toBe(3); // pr-1, pr-2, pr-4
    expect(shipwrightRow?.[colIndex(t, "qualifyingCount")]).toBe(2); // pr-1, pr-2 only
    expect(shipwrightRow?.[colIndex(t, "commitSum")]).toBe(8); // 3 + 5
    expect(shipwrightRow?.[colIndex(t, "docsRefreshSum")]).toBe(1); // 1 + 0
    expect(shipwrightRow?.[colIndex(t, "reviewPatchSum")]).toBe(3); // 1 + 2
    expect(shipwrightRow?.[colIndex(t, "ciFixSum")]).toBe(1); // 0 + 1
    expect(shipwrightRow?.[colIndex(t, "implementationSum")]).toBe(3); // 1 + 2

    const ciRow = rowFor(t, "org/alpha", "ci");
    expect(ciRow?.[colIndex(t, "count")]).toBe(1);
    expect(ciRow?.[colIndex(t, "qualifyingCount")]).toBe(0);
    expect(ciRow?.[colIndex(t, "commitSum")]).toBe(0);
  });

  test("a null breakdown field on an otherwise-qualifying PR contributes 0 to that field's sum", async () => {
    const prs: PrRecord[] = [
      {
        id: "pr-1",
        repo: "org/gamma",
        state: "merged",
        origin: "shipwright",
        mergedAt: "2026-06-01T12:00:00.000Z",
        commitCount: 4,
        commitsDocsRefresh: null,
        commitsReviewPatch: null,
        commitsCiFix: null,
        commitsImplementation: null,
      },
    ];

    const provider = buildProvider([], prs);
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: RANGE_WIDE,
      groupBy: "week",
    });

    const row = rowFor(t, "org/gamma", "shipwright");
    expect(row?.[colIndex(t, "qualifyingCount")]).toBe(1);
    expect(row?.[colIndex(t, "commitSum")]).toBe(4);
    expect(row?.[colIndex(t, "docsRefreshSum")]).toBe(0);
    expect(row?.[colIndex(t, "reviewPatchSum")]).toBe(0);
    expect(row?.[colIndex(t, "ciFixSum")]).toBe(0);
    expect(row?.[colIndex(t, "implementationSum")]).toBe(0);
  });

  test("zero qualifying PRs for a repo → commit columns are all 0 (api.ts turns this into null)", async () => {
    const prs: PrRecord[] = [
      {
        id: "pr-1",
        repo: "org/delta",
        state: "merged",
        origin: "human",
        mergedAt: "2026-06-01T12:00:00.000Z",
        commitCount: 7,
      },
    ];

    const provider = buildProvider([], prs);
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: RANGE_WIDE,
      groupBy: "week",
    });

    const row = rowFor(t, "org/delta", "human");
    expect(row?.[colIndex(t, "qualifyingCount")]).toBe(0);
    expect(row?.[colIndex(t, "commitSum")]).toBe(0);
  });
});

describe("TaskStoreProvider.summary (unit) — released counts as shipped (MPD-1.6)", () => {
  test("released tasks count in tasks_completed alongside deployed and merged", async () => {
    const base = {
      repo: "org/repo",
      startedAt: "2026-06-02T08:00:00.000Z",
      completedAt: "2026-06-02T12:00:00.000Z",
      createdAt: "2026-06-01T08:00:00.000Z",
    };
    const tasks: TaskRecord[] = [
      { ...base, id: "QS-1.1", status: "released" },
      { ...base, id: "QS-1.2", status: "deployed" },
      { ...base, id: "QS-1.3", status: "pending" },
    ];
    const provider = buildProvider(tasks, []);
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    expect(t.results[0][colIndex(t, "tasks_completed")]).toBe(2);
  });
});

describe("avgPositiveCycleHours (unit) — the single cycle-time function", () => {
  const base = {
    createdAt: "2026-06-01T00:00:00.000Z",
    status: "merged" as const,
  };
  const task = (id: string, start: string, end: string): TaskRecord => ({
    ...base,
    id,
    startedAt: start,
    completedAt: end,
  });

  test("averages start-to-merge hours", () => {
    const tasks = [
      task("A-1.1", "2026-06-02T08:00:00.000Z", "2026-06-02T10:00:00.000Z"),
      task("A-1.2", "2026-06-03T08:00:00.000Z", "2026-06-03T12:00:00.000Z"),
    ];
    expect(avgPositiveCycleHours(tasks)).toBe(3);
  });

  test("ignores zero, negative and unstarted durations", () => {
    const tasks = [
      task("A-1.1", "2026-06-02T08:00:00.000Z", "2026-06-02T10:00:00.000Z"),
      task("A-1.2", "2026-06-03T08:00:00.000Z", "2026-06-03T08:00:00.000Z"),
      task("A-1.3", "2026-06-04T12:00:00.000Z", "2026-06-04T08:00:00.000Z"),
      { ...base, id: "A-1.4" },
    ];
    expect(avgPositiveCycleHours(tasks)).toBe(2);
  });

  test("is null when no task has a positive duration", () => {
    expect(avgPositiveCycleHours([])).toBeNull();
  });

  test("speed-row cycle time and feature-table hours column come from the same function", async () => {
    const tasks = [
      task("FT-1.1", "2026-06-02T08:00:00.000Z", "2026-06-02T10:00:00.000Z"),
      task("FT-1.2", "2026-06-03T08:00:00.000Z", "2026-06-03T12:00:00.000Z"),
      task("FT-1.3", "2026-06-04T08:00:00.000Z", "2026-06-04T08:00:00.000Z"),
      task("FT-1.4", "2026-06-05T12:00:00.000Z", "2026-06-05T08:00:00.000Z"),
    ];
    const provider = buildProvider(tasks, []);
    const summary = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    const features = await provider.query({
      ...OWN_SCOPE,
      kind: "featuresTasks",
      range: RANGE,
    });
    const speedRow =
      summary.results[0][colIndex(summary, "avg_cycle_time_hours")];
    const featureHours =
      features.results[0][colIndex(features, "avg_actual_h")];
    expect(speedRow).toBe(3);
    expect(featureHours).toBe(speedRow);
    expect(speedRow).toBe(avgPositiveCycleHours(tasks));
  });
});

describe("simplifyCategoryTotals (unit)", () => {
  test("category totals sum to the headline total", () => {
    const tasks = [
      {
        id: "S-1.1",
        status: "merged",
        simplifyDry: 2,
        simplifyDeadCode: 1,
        simplifyNaming: 0,
        simplifyComplexity: 3,
        simplifyConsistency: 1,
      },
      {
        id: "S-1.2",
        status: "merged",
        simplifyDry: null,
        simplifyDeadCode: 4,
      },
    ] as TaskRecord[];
    const t = simplifyCategoryTotals(tasks);
    expect(t).toEqual({
      dry: 2,
      deadCode: 5,
      naming: 0,
      complexity: 3,
      consistency: 1,
      total: 11,
    });
    expect(t.dry + t.deadCode + t.naming + t.complexity + t.consistency).toBe(
      t.total,
    );
  });
});

describe("hourBucket", () => {
  test("formats the dashboard-timezone wall-clock hour", () => {
    // June: Pacific daylight time (UTC-7).
    expect(hourBucket("2026-06-02T08:30:00.000Z")).toBe("2026-06-02T01:00");
  });

  test("rolls back across the date boundary", () => {
    expect(hourBucket("2026-06-02T03:00:00.000Z")).toBe("2026-06-01T20:00");
  });

  test("uses standard time in winter", () => {
    expect(hourBucket("2026-01-15T08:00:00.000Z")).toBe("2026-01-15T00:00");
  });

  test("midnight renders as 00, not 24", () => {
    expect(hourBucket("2026-06-02T07:00:00.000Z")).toBe("2026-06-02T00:00");
  });

  test("unparseable timestamp matches dayBucket's fallback", () => {
    expect(hourBucket("nope")).toBe("Invalid Date");
  });
});
