/**
 * metrics/src/providers/task-store-provider.integration.test.ts
 * Integration: drive TaskStoreProvider over Recorded task-store + admin doubles
 * with a FixedClock, asserting it emits sql-provider-identical MetricTables for
 * the headline kinds, that token totals = cron + chat (no double-counting), that
 * a custom {from,to} range filters cassette rows, and that every kind return a
 * table without throwing.
 */

import { describe, expect, test } from "bun:test";
import type { CronRunTokenStats } from "../lib/admin-metrics-client.ts";
import type {
  PrRecord,
  TaskRecord,
  TaskStoreClient,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import type { MetricQuery } from "../metrics-provider.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import {
  avgPositiveCycleHours,
  TaskStoreProvider,
} from "./task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

// ─── Call-counting wrapper ──────────────────────────────────────────────────
//
// Local to this test file: decorates a TaskStoreClient with per-method call
// counters so tests can assert on how many times the underlying client was
// actually invoked (e.g. to prove the coalescing cache dedupes concurrent
// same-window reads), without adding any global mocking.

class CountingTaskStoreClient implements TaskStoreClient {
  listTasksCallCount = 0;
  listPrsCallCount = 0;

  constructor(private readonly inner: TaskStoreClient) {}

  async listTasks(
    params: Parameters<TaskStoreClient["listTasks"]>[0],
  ): Promise<TaskRecord[]> {
    this.listTasksCallCount++;
    return this.inner.listTasks(params);
  }

  async listPrs(
    params: Parameters<TaskStoreClient["listPrs"]>[0],
  ): Promise<PrRecord[]> {
    this.listPrsCallCount++;
    return this.inner.listPrs(params);
  }

  exportTaskPages(params?: Parameters<TaskStoreClient["exportTaskPages"]>[0]) {
    return this.inner.exportTaskPages(params);
  }

  exportPrPages(params?: Parameters<TaskStoreClient["exportPrPages"]>[0]) {
    return this.inner.exportPrPages(params);
  }

  exportReviewFindingPages(
    params?: Parameters<TaskStoreClient["exportReviewFindingPages"]>[0],
  ) {
    return this.inner.exportReviewFindingPages(params);
  }

  listSiblingUsage(params: Parameters<TaskStoreClient["listSiblingUsage"]>[0]) {
    return this.inner.listSiblingUsage(params);
  }

  listAdvisorySiblingFindings(
    params: Parameters<TaskStoreClient["listAdvisorySiblingFindings"]>[0],
  ) {
    return this.inner.listAdvisorySiblingFindings(params);
  }

  getEditedAfterPlanning(
    params: Parameters<TaskStoreClient["getEditedAfterPlanning"]>[0],
  ) {
    return this.inner.getEditedAfterPlanning(params);
  }

  listStageTasks(params: Parameters<TaskStoreClient["listStageTasks"]>[0]) {
    return this.inner.listStageTasks(params);
  }

  listStagePrs(params: Parameters<TaskStoreClient["listStagePrs"]>[0]) {
    return this.inner.listStagePrs(params);
  }

  listQualityPrs(params: Parameters<TaskStoreClient["listQualityPrs"]>[0]) {
    return this.inner.listQualityPrs(params);
  }

  listSpecs(params?: Parameters<TaskStoreClient["listSpecs"]>[0]) {
    return this.inner.listSpecs(params);
  }

  listPlanTasks(params: Parameters<TaskStoreClient["listPlanTasks"]>[0]) {
    return this.inner.listPlanTasks(params);
  }

  listVerdictPrs(params?: Parameters<TaskStoreClient["listVerdictPrs"]>[0]) {
    return this.inner.listVerdictPrs(params);
  }

  listPlanDocuments(
    params?: Parameters<TaskStoreClient["listPlanDocuments"]>[0],
  ) {
    return this.inner.listPlanDocuments(params);
  }

  listSystemCrons() {
    return this.inner.listSystemCrons();
  }

  listCronTasks(params: Parameters<TaskStoreClient["listCronTasks"]>[0]) {
    return this.inner.listCronTasks(params);
  }

  listPrsUpdatedSince(since: string) {
    return this.inner.listPrsUpdatedSince(since);
  }

  listLatestCoverage(
    params: Parameters<TaskStoreClient["listLatestCoverage"]>[0],
  ) {
    return this.inner.listLatestCoverage(params);
  }

  listCoverageHistory(
    params: Parameters<TaskStoreClient["listCoverageHistory"]>[0],
  ) {
    return this.inner.listCoverageHistory(params);
  }

  listWaitingSessions(
    params?: Parameters<TaskStoreClient["listWaitingSessions"]>[0],
  ) {
    return this.inner.listWaitingSessions(params);
  }

  getReadinessSummary(
    params?: Parameters<TaskStoreClient["getReadinessSummary"]>[0],
  ) {
    return this.inner.getReadinessSummary(params);
  }

  getReadinessCatalogue() {
    return this.inner.getReadinessCatalogue();
  }

  getReviewPassSummary(
    params?: Parameters<TaskStoreClient["getReviewPassSummary"]>[0],
  ) {
    return this.inner.getReviewPassSummary(params);
  }

  getBlockSummary(params: Parameters<TaskStoreClient["getBlockSummary"]>[0]) {
    return this.inner.getBlockSummary(params);
  }

  listBlockEpisodePages(
    params: Parameters<TaskStoreClient["listBlockEpisodePages"]>[0],
  ) {
    return this.inner.listBlockEpisodePages(params);
  }

  getWaitingOnDependencyCount(
    params: Parameters<TaskStoreClient["getWaitingOnDependencyCount"]>[0],
  ) {
    return this.inner.getWaitingOnDependencyCount(params);
  }

  getVerificationCheckSummary(
    params: Parameters<TaskStoreClient["getVerificationCheckSummary"]>[0],
  ) {
    return this.inner.getVerificationCheckSummary(params);
  }
}

// ─── Cassettes ────────────────────────────────────────────────────────────────

const TASKS: TaskRecord[] = [
  {
    id: "QS-1.1",
    status: "merged",
    session: "cron",
    hours: 5,
    complexity: 3,
    pr: 1,
    startedAt: "2026-06-02T08:00:00.000Z",
    completedAt: "2026-06-02T12:00:00.000Z",
    mergedAt: "2026-06-02T12:00:00.000Z",
    prCreatedAt: "2026-06-02T11:00:00.000Z",
    ciFixAttempts: 0,
    simplifyTotal: 2,
    createdAt: "2026-06-01T08:00:00.000Z",
    coverageDelta: 2.5,
    simplifyDry: 4,
    simplifyDeadCode: 2,
    simplifyNaming: 6,
    simplifyComplexity: 1,
    simplifyConsistency: 3,
  },
  {
    id: "QS-1.2",
    status: "done",
    session: "cron",
    hours: 3,
    complexity: 2,
    pr: 2,
    startedAt: "2026-06-03T09:00:00.000Z",
    completedAt: "2026-06-03T15:00:00.000Z",
    mergedAt: "2026-06-03T15:00:00.000Z",
    prCreatedAt: "2026-06-03T14:00:00.000Z",
    ciFixAttempts: 2,
    simplifyTotal: 1,
    createdAt: "2026-06-02T08:00:00.000Z",
    coverageDelta: null,
    simplifyDry: 2,
    simplifyDeadCode: 0,
    simplifyNaming: 4,
    simplifyComplexity: 3,
    simplifyConsistency: 1,
  },
  {
    id: "MQ-2.1",
    status: "blocked",
    session: "chat",
    hours: 4,
    complexity: 5,
    startedAt: "2026-06-04T08:00:00.000Z",
    createdAt: "2026-06-04T07:00:00.000Z",
  },
  {
    id: "PV-9.9",
    status: "merged",
    session: "cron",
    hours: 8,
    complexity: 4,
    startedAt: "2026-07-10T08:00:00.000Z",
    completedAt: "2026-07-10T16:00:00.000Z",
    mergedAt: "2026-07-10T16:00:00.000Z",
    ciFixAttempts: 0,
    simplifyTotal: 0,
    createdAt: "2026-07-09T08:00:00.000Z",
  },
];

// Neither fixture carries a stored task link — PullRequest.taskId was
// dropped in PTL-3.1 after proving unreliable (~10% populated).
const PRS: PrRecord[] = [
  {
    id: "pr-1",
    prNumber: 1,
    reviewState: "approved",
    createdAt: "2026-06-02T11:00:00.000Z",
    mergedAt: "2026-06-02T12:00:00.000Z",
    reviewCycles: 1,
    patchCycles: 1,
  },
  {
    id: "pr-2",
    prNumber: 2,
    reviewState: "posted",
    createdAt: "2026-06-03T14:00:00.000Z",
    mergedAt: "2026-06-03T15:00:00.000Z",
    reviewCycles: 2,
    patchCycles: 1,
  },
];

// MPC-1.1 shipwright_prs_merged fixture. The shared PRS set above carries
// neither `state` nor `origin`, so it only exercises the false branch of the
// `state === "merged" && origin === "shipwright"` predicate. This set covers
// the true branch plus a near-miss for each half, so flipping or dropping
// either conjunct fails a test.
const ORIGIN_PRS: PrRecord[] = [
  // Matches: merged + shipwright, on 2026-06-02.
  {
    id: "pr-sw-1",
    prNumber: 11,
    reviewState: "approved",
    state: "merged",
    origin: "shipwright",
    createdAt: "2026-06-02T09:00:00.000Z",
    mergedAt: "2026-06-02T10:00:00.000Z",
    reviewCycles: 1,
    patchCycles: 0,
  },
  // Matches: merged + shipwright, on 2026-06-03 (separate trends bucket).
  {
    id: "pr-sw-2",
    prNumber: 12,
    reviewState: "approved",
    state: "merged",
    origin: "shipwright",
    createdAt: "2026-06-03T09:00:00.000Z",
    mergedAt: "2026-06-03T10:00:00.000Z",
    reviewCycles: 1,
    patchCycles: 1,
  },
  // Near-miss on `origin`: merged, but human-authored. Shares 2026-06-03
  // with pr-sw-2 so an origin-blind count would report 2 for that day.
  {
    id: "pr-human-1",
    prNumber: 13,
    reviewState: "approved",
    state: "merged",
    origin: "human",
    createdAt: "2026-06-03T11:00:00.000Z",
    mergedAt: "2026-06-03T12:00:00.000Z",
    reviewCycles: 1,
    patchCycles: 0,
  },
  // Near-miss on `state`: shipwright-authored, but still open. Anchors to
  // createdAt (2026-06-04) since mergedAt is null.
  {
    id: "pr-sw-open",
    prNumber: 14,
    reviewState: "pending",
    state: "open",
    origin: "shipwright",
    createdAt: "2026-06-04T09:00:00.000Z",
    mergedAt: null,
    reviewCycles: 1,
    patchCycles: 0,
  },
];

const agg = (
  input: number,
  output: number,
  cacheRead: number,
  cacheCreation: number,
) => ({
  input,
  output,
  cacheRead,
  cacheCreation,
  total: input + output + cacheRead + cacheCreation,
});

const CRON_STATS: CronRunTokenStats = {
  totals: agg(1000, 500, 200, 100),
  byAgent: [{ key: "agent-a", ...agg(1000, 500, 200, 100) }],
  byCron: [
    // Legacy, no-phase rows (fall back to today's cronId-only grouping).
    { key1: "agent-a", key2: "ship-loop", ...agg(700, 350, 140, 70) },
    { key1: "agent-a", key2: "patrol", ...agg(300, 150, 60, 30) },
  ],
  byModel: [{ key1: "agent-a", key2: "opus", ...agg(1000, 500, 200, 100) }],
  daily: [{ period: "2026-06-02", ...agg(1000, 500, 200, 100) }],
  byCronModel: [
    {
      key1: "agent-a:ship-loop",
      key2: "opus",
      ...agg(700, 350, 140, 70),
    },
    {
      key1: "agent-a:patrol",
      key2: "opus",
      ...agg(300, 150, 60, 30),
    },
  ],
  byPhase: [],
};

// ─── Harness ──────────────────────────────────────────────────────────────────

const CLOCK = FixedClock("2026-06-10T12:00:00.000Z");

function buildProvider(prs: PrRecord[] = PRS) {
  const taskStore = new RecordedTaskStoreClient(TASKS, prs);
  const admin = new RecordedAdminMetricsClient(CRON_STATS);
  return new TaskStoreProvider(taskStore, admin, CLOCK);
}

const RANGE = { from: "2026-06-01", to: "2026-06-07" } as const;

function colIndex(table: { columns: string[] }, name: string): number {
  return table.columns.indexOf(name);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("TaskStoreProvider (integration)", () => {
  test("summary aggregates completed/blocked tasks in window", async () => {
    const provider = buildProvider();
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });

    expect(t.columns).toEqual([
      "tasks_completed",
      "tasks_blocked",
      "avg_cycle_time_hours",
      "avg_estimated_hours",
      "ci_gates_total",
      "ci_first_pass",
      "avg_fix_attempts",
      "simplify_total",
      "simplify_total_fixes",
      "simplify_total_dry",
      "simplify_total_dead_code",
      "simplify_total_naming",
      "simplify_total_complexity",
      "simplify_total_consistency",
      "clean_first_review_total",
      "clean_first_review_clean",
      "shipwright_prs_merged",
      "complexity_1",
      "complexity_2",
      "complexity_3",
      "complexity_4",
      "complexity_5",
      "merged_prs_total",
      "shipwright_prs_merged_7d",
      "cron_tasks_created",
      "cron_tasks_shipped",
      "avg_merge_to_deployed_hours",
      "merge_to_deployed_tasks",
      "waiting_on_person",
      "no_coverage_repos",
    ]);
    const row = t.results[0];
    // QS-1.1 + QS-1.2 completed; PV-9.9 out of window.
    expect(row[colIndex(t, "tasks_completed")]).toBe(2);
    expect(row[colIndex(t, "tasks_blocked")]).toBe(1);
    // ci_gates_total = completed with a recorded ciFixAttempts (both)
    expect(row[colIndex(t, "ci_gates_total")]).toBe(2);
    // ci_first_pass = ciFixAttempts === 0 → only QS-1.1
    expect(row[colIndex(t, "ci_first_pass")]).toBe(1);
    expect(row[colIndex(t, "complexity_3")]).toBe(1);
    expect(row[colIndex(t, "complexity_2")]).toBe(1);
    // The shared PRS fixtures carry no origin, so none is a Shipwright-origin
    // merge: clean-first-review is 0 of 0 (covered by ORIGIN_PRS below).
    expect(row[colIndex(t, "clean_first_review_total")]).toBe(0);
    expect(row[colIndex(t, "clean_first_review_clean")]).toBe(0);
    // cycle time: QS-1.1 4h + QS-1.2 6h
    expect(row[colIndex(t, "avg_cycle_time_hours")]).toBe(5);
    // Neither fixture PR has origin "shipwright" — shipwright_prs_merged is 0.
    // The true-match branch is covered by the ORIGIN_PRS tests below.
    expect(row[colIndex(t, "shipwright_prs_merged")]).toBe(0);
    // simplify category totals: QS-1.1 (4,2,6,1,3) + QS-1.2 (2,0,4,3,1)
    expect(row[colIndex(t, "simplify_total_dry")]).toBe(6);
    expect(row[colIndex(t, "simplify_total_dead_code")]).toBe(2);
    expect(row[colIndex(t, "simplify_total_naming")]).toBe(10);
    expect(row[colIndex(t, "simplify_total_complexity")]).toBe(4);
    expect(row[colIndex(t, "simplify_total_consistency")]).toBe(4);
  });

  test("summary simplify category totals sum to the headline total fixes", async () => {
    const provider = buildProvider();
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    const row = t.results[0];
    const categories = [
      "simplify_total_dry",
      "simplify_total_dead_code",
      "simplify_total_naming",
      "simplify_total_complexity",
      "simplify_total_consistency",
    ].reduce((acc, c) => acc + Number(row[colIndex(t, c)]), 0);
    expect(categories).toBe(26);
    expect(row[colIndex(t, "simplify_total_fixes")]).toBe(categories);
  });

  test("summary and trends carry no always-null or removed columns", async () => {
    const provider = buildProvider();
    const removed = [
      "avg_actual_hours",
      "avg_retries",
      "avg_files_changed",
      "avg_fix_cascade_depth",
      "avg_review_findings",
      "coverage_reports",
      "avg_coverage_delta",
    ];
    const summary = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    const trends = await provider.query({
      ...OWN_SCOPE,
      kind: "trends",
      range: RANGE,
      groupBy: "day",
    });
    for (const col of removed) {
      expect(summary.columns).not.toContain(col);
      expect(trends.columns).not.toContain(col);
    }
  });

  test("summary cycle time and feature-table hours share one calculation", async () => {
    const tasks: TaskRecord[] = [
      {
        id: "CT-1.1",
        status: "merged",
        startedAt: "2026-06-02T08:00:00.000Z",
        completedAt: "2026-06-02T10:00:00.000Z",
        createdAt: "2026-06-01T08:00:00.000Z",
      },
      {
        id: "CT-1.2",
        status: "merged",
        startedAt: "2026-06-03T08:00:00.000Z",
        completedAt: "2026-06-03T12:00:00.000Z",
        createdAt: "2026-06-02T08:00:00.000Z",
      },
      {
        // zero-duration task must be ignored by both
        id: "CT-1.3",
        status: "merged",
        startedAt: "2026-06-04T08:00:00.000Z",
        completedAt: "2026-06-04T08:00:00.000Z",
        createdAt: "2026-06-03T08:00:00.000Z",
      },
    ];
    const provider = new TaskStoreProvider(
      new RecordedTaskStoreClient(tasks, []),
      new RecordedAdminMetricsClient(CRON_STATS),
      CLOCK,
    );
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
    const cycle = summary.results[0][colIndex(summary, "avg_cycle_time_hours")];
    expect(cycle).toBe(3);
    expect(features.results[0][colIndex(features, "avg_actual_h")]).toBe(cycle);
    expect(cycle).toBe(avgPositiveCycleHours(tasks));
  });

  test("featuresTasks clean first review per feature uses the summary rule", async () => {
    const mk = (id: string, pr: number): TaskRecord => ({
      id,
      status: "merged",
      repo: "org/alpha",
      pr,
      startedAt: "2026-06-02T08:00:00.000Z",
      completedAt: "2026-06-02T12:00:00.000Z",
      mergedAt: "2026-06-02T12:00:00.000Z",
      createdAt: "2026-06-01T08:00:00.000Z",
    });
    const mkPr = (n: number, over: Partial<PrRecord> = {}): PrRecord => ({
      id: `pr-${n}`,
      repo: "org/alpha",
      prNumber: n,
      reviewState: "approved",
      state: "merged",
      origin: "shipwright",
      createdAt: "2026-06-02T09:00:00.000Z",
      mergedAt: "2026-06-02T10:00:00.000Z",
      reviewCycles: 1,
      patchCycles: 0,
      ...over,
    });
    const tasks = [
      mk("FA-1.1", 1),
      mk("FA-1.2", 2),
      mk("FA-1.3", 3),
      mk("FB-1.1", 4),
    ];
    const prs = [
      mkPr(1),
      mkPr(2, { patchCycles: 1 }),
      mkPr(3, { reviewCycles: 0 }), // never reviewed: excluded
      mkPr(4, { origin: "human" }), // not Shipwright-origin: excluded
    ];
    const provider = new TaskStoreProvider(
      new RecordedTaskStoreClient(tasks, prs),
      new RecordedAdminMetricsClient(CRON_STATS),
      CLOCK,
    );
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "featuresTasks",
      range: RANGE,
    });
    const byPrefix = new Map(
      t.results.map((r) => [
        r[colIndex(t, "feature_prefix")],
        [
          r[colIndex(t, "clean_first_review_total")],
          r[colIndex(t, "clean_first_review_clean")],
        ],
      ]),
    );
    expect(byPrefix.get("FA")).toEqual([2, 1]);
    expect(byPrefix.get("FB")).toEqual([0, 0]);
  });

  test("summary shipwright_prs_merged counts only merged shipwright-origin PRs", async () => {
    const provider = buildProvider(ORIGIN_PRS);
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    const row = t.results[0];

    // Clean first review: pr-sw-1 (clean) and pr-sw-2 (patched) are reviewed
    // Shipwright merges; the human merge and the open PR are excluded.
    expect(row[colIndex(t, "clean_first_review_total")]).toBe(2);
    expect(row[colIndex(t, "clean_first_review_clean")]).toBe(1);
    // …but only pr-sw-1 and pr-sw-2 are merged AND shipwright-authored.
    // pr-human-1 fails the origin half; pr-sw-open fails the state half.
    expect(row[colIndex(t, "shipwright_prs_merged")]).toBe(2);
  });

  test("trends shipwright_prs_merged buckets merged shipwright PRs per period", async () => {
    const provider = buildProvider(ORIGIN_PRS);
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "trends",
      range: RANGE,
      groupBy: "day",
    });
    const day = (p: string) =>
      t.results.find((r) => r[colIndex(t, "period")] === p);

    // pr-sw-1 merges on 2026-06-02.
    expect(day("2026-06-02")?.[colIndex(t, "shipwright_prs_merged")]).toBe(1);
    // pr-sw-2 and pr-human-1 both merge on 2026-06-03; only the former counts.
    expect(day("2026-06-03")?.[colIndex(t, "clean_first_review_total")]).toBe(
      1,
    );
    expect(day("2026-06-03")?.[colIndex(t, "clean_first_review_clean")]).toBe(
      0,
    );
    expect(day("2026-06-03")?.[colIndex(t, "shipwright_prs_merged")]).toBe(1);
    // pr-sw-open anchors to 2026-06-04 but is not merged → 0.
    expect(day("2026-06-04")?.[colIndex(t, "clean_first_review_total")]).toBe(
      0,
    );
    expect(day("2026-06-04")?.[colIndex(t, "shipwright_prs_merged")]).toBe(0);
  });

  test("summary simplify category totals ignore tasks with null/undefined values", async () => {
    const tasks: TaskRecord[] = [
      {
        id: "SX-1.1",
        status: "merged",
        startedAt: "2026-06-02T08:00:00.000Z",
        completedAt: "2026-06-02T12:00:00.000Z",
        mergedAt: "2026-06-02T12:00:00.000Z",
        createdAt: "2026-06-01T08:00:00.000Z",
        simplifyDry: 6,
        simplifyDeadCode: 4,
        simplifyNaming: 8,
        simplifyComplexity: 2,
        simplifyConsistency: 5,
      },
      {
        id: "SX-1.2",
        status: "merged",
        startedAt: "2026-06-03T08:00:00.000Z",
        completedAt: "2026-06-03T12:00:00.000Z",
        mergedAt: "2026-06-03T12:00:00.000Z",
        createdAt: "2026-06-02T08:00:00.000Z",
        simplifyDry: null,
        simplifyDeadCode: null,
        simplifyNaming: null,
        simplifyComplexity: null,
        simplifyConsistency: null,
      },
      {
        id: "SX-1.3",
        status: "merged",
        startedAt: "2026-06-04T08:00:00.000Z",
        completedAt: "2026-06-04T12:00:00.000Z",
        mergedAt: "2026-06-04T12:00:00.000Z",
        createdAt: "2026-06-03T08:00:00.000Z",
        // simplify* fields intentionally omitted (undefined)
      },
    ];
    const taskStore = new RecordedTaskStoreClient(tasks, []);
    const admin = new RecordedAdminMetricsClient(CRON_STATS);
    const provider = new TaskStoreProvider(taskStore, admin, CLOCK);

    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    const row = t.results[0];
    // Only SX-1.1 has non-null simplify category values → totals equal its
    // own values; null/undefined tasks contribute nothing.
    expect(row[colIndex(t, "simplify_total_dry")]).toBe(6);
    expect(row[colIndex(t, "simplify_total_dead_code")]).toBe(4);
    expect(row[colIndex(t, "simplify_total_naming")]).toBe(8);
    expect(row[colIndex(t, "simplify_total_complexity")]).toBe(2);
    expect(row[colIndex(t, "simplify_total_consistency")]).toBe(5);
    expect(row[colIndex(t, "simplify_total_fixes")]).toBe(25);
  });

  test("summary simplify category totals are 0 when no tasks have simplify data", async () => {
    const tasks: TaskRecord[] = [
      {
        id: "SX-2.1",
        status: "merged",
        startedAt: "2026-06-02T08:00:00.000Z",
        completedAt: "2026-06-02T12:00:00.000Z",
        mergedAt: "2026-06-02T12:00:00.000Z",
        createdAt: "2026-06-01T08:00:00.000Z",
      },
    ];
    const taskStore = new RecordedTaskStoreClient(tasks, []);
    const admin = new RecordedAdminMetricsClient(CRON_STATS);
    const provider = new TaskStoreProvider(taskStore, admin, CLOCK);

    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    const row = t.results[0];
    expect(row[colIndex(t, "simplify_total_dry")]).toBe(0);
    expect(row[colIndex(t, "simplify_total_dead_code")]).toBe(0);
    expect(row[colIndex(t, "simplify_total_naming")]).toBe(0);
    expect(row[colIndex(t, "simplify_total_complexity")]).toBe(0);
    expect(row[colIndex(t, "simplify_total_consistency")]).toBe(0);
  });

  test("trends per-period simplify_total_* columns carry per-period totals", async () => {
    const provider = buildProvider();
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "trends",
      range: RANGE,
      groupBy: "day",
    });

    // QS-1.1 completes on 2026-06-02 with simplifyDry=4, simplifyDeadCode=2,
    // simplifyNaming=6, simplifyComplexity=1, simplifyConsistency=3.
    const day1 = t.results.find(
      (r) => r[colIndex(t, "period")] === "2026-06-02",
    );
    expect(day1).toBeDefined();
    expect(day1?.[colIndex(t, "simplify_total_dry")]).toBe(4);
    expect(day1?.[colIndex(t, "simplify_total_dead_code")]).toBe(2);
    expect(day1?.[colIndex(t, "simplify_total_naming")]).toBe(6);
    expect(day1?.[colIndex(t, "simplify_total_complexity")]).toBe(1);
    expect(day1?.[colIndex(t, "simplify_total_consistency")]).toBe(3);

    // QS-1.2 completes on 2026-06-03 with simplifyDry=2, simplifyDeadCode=0,
    // simplifyNaming=4, simplifyComplexity=3, simplifyConsistency=1.
    const day2 = t.results.find(
      (r) => r[colIndex(t, "period")] === "2026-06-03",
    );
    expect(day2).toBeDefined();
    expect(day2?.[colIndex(t, "simplify_total_dry")]).toBe(2);
    expect(day2?.[colIndex(t, "simplify_total_dead_code")]).toBe(0);
    expect(day2?.[colIndex(t, "simplify_total_naming")]).toBe(4);
    expect(day2?.[colIndex(t, "simplify_total_complexity")]).toBe(3);
    expect(day2?.[colIndex(t, "simplify_total_consistency")]).toBe(1);
  });

  test("custom {from,to} range filters out-of-window tasks", async () => {
    const provider = buildProvider();
    // Window covering only July → only PV-9.9 completes
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: { from: "2026-07-01", to: "2026-07-31" },
    });
    const row = t.results[0];
    expect(row[colIndex(t, "tasks_completed")]).toBe(1);
    expect(row[colIndex(t, "tasks_blocked")]).toBe(0);
  });

  test("task with only createdAt (no completedAt/mergedAt/startedAt) anchors on createdAt for window filtering", async () => {
    // A task that was created but never started should still be filterable
    // by its createdAt timestamp, which becomes the anchor point.
    const tasks: TaskRecord[] = [
      {
        id: "ANCHOR-1",
        status: "blocked",
        createdAt: "2026-06-05T10:00:00.000Z",
        // No completedAt, mergedAt, or startedAt — only createdAt.
      },
      {
        id: "OUT-OF-WINDOW",
        status: "blocked",
        createdAt: "2026-07-05T10:00:00.000Z",
      },
    ];
    const taskStore = new RecordedTaskStoreClient(tasks, []);
    const admin = new RecordedAdminMetricsClient(CRON_STATS);
    const provider = new TaskStoreProvider(taskStore, admin, CLOCK);

    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: { from: "2026-06-01", to: "2026-06-07" },
    });
    // Only ANCHOR-1 should be included because its createdAt is in the window;
    // OUT-OF-WINDOW has createdAt in July, outside the June 1-7 window.
    const row = t.results[0];
    expect(row[colIndex(t, "tasks_blocked")]).toBe(1);
  });

  test("every kind return a non-throwing MetricTable", async () => {
    const provider = buildProvider();
    const kinds: MetricQuery[] = [
      { ...OWN_SCOPE, kind: "summary", range: RANGE },
      { ...OWN_SCOPE, kind: "trends", range: RANGE, groupBy: "day" },
      { ...OWN_SCOPE, kind: "featuresTasks", range: RANGE },
      { ...OWN_SCOPE, kind: "featuresCi", range: RANGE },
    ];
    for (const q of kinds) {
      const t = await provider.query(q);
      expect(Array.isArray(t.columns)).toBe(true);
      expect(t.columns.length).toBeGreaterThan(0);
      expect(Array.isArray(t.results)).toBe(true);
      expect(t.types.length).toBe(t.columns.length);
      expect(t.hasMore).toBe(false);
      expect(t.limit).toBe(100);
    }
  });

  test("repo-scoped provider counts only the target repo's tasks", async () => {
    // Two repos in the store, both inside the window. A repo-scoped provider
    // must see only its repo's tasks.
    const repoTasks: TaskRecord[] = [
      {
        id: "RA-1.1",
        status: "merged",
        startedAt: "2026-06-02T08:00:00.000Z",
        completedAt: "2026-06-02T12:00:00.000Z",
        mergedAt: "2026-06-02T12:00:00.000Z",
        createdAt: "2026-06-01T08:00:00.000Z",
        ciFixAttempts: 0,
        repo: "org/alpha",
      },
      {
        id: "RB-1.1",
        status: "merged",
        startedAt: "2026-06-03T08:00:00.000Z",
        completedAt: "2026-06-03T12:00:00.000Z",
        mergedAt: "2026-06-03T12:00:00.000Z",
        createdAt: "2026-06-02T08:00:00.000Z",
        ciFixAttempts: 0,
        repo: "org/beta",
      },
    ];
    const repoPrs: PrRecord[] = [
      {
        id: "pr-a",
        reviewState: "approved",
        state: "merged",
        origin: "shipwright",
        reviewCycles: 1,
        patchCycles: 0,
        mergedAt: "2026-06-02T12:00:00.000Z",
        repo: "org/alpha",
      },
      {
        id: "pr-b",
        reviewState: "approved",
        state: "merged",
        origin: "shipwright",
        reviewCycles: 1,
        patchCycles: 0,
        mergedAt: "2026-06-03T12:00:00.000Z",
        repo: "org/beta",
      },
    ];
    const taskStore = new RecordedTaskStoreClient(repoTasks, repoPrs);
    const admin = new RecordedAdminMetricsClient(CRON_STATS);
    const provider = new TaskStoreProvider(
      taskStore,
      admin,
      CLOCK,
      "org/alpha",
    );

    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    const row = t.results[0];
    expect(row[colIndex(t, "tasks_completed")]).toBe(1);
    // Only org/alpha's reviewed Shipwright merge counts.
    expect(row[colIndex(t, "clean_first_review_total")]).toBe(1);
    expect(row[colIndex(t, "clean_first_review_clean")]).toBe(1);
  });

  test("unscoped provider counts both repos' tasks", async () => {
    const repoTasks: TaskRecord[] = [
      {
        id: "RA-1.1",
        status: "merged",
        startedAt: "2026-06-02T08:00:00.000Z",
        completedAt: "2026-06-02T12:00:00.000Z",
        mergedAt: "2026-06-02T12:00:00.000Z",
        createdAt: "2026-06-01T08:00:00.000Z",
        repo: "org/alpha",
      },
      {
        id: "RB-1.1",
        status: "merged",
        startedAt: "2026-06-03T08:00:00.000Z",
        completedAt: "2026-06-03T12:00:00.000Z",
        mergedAt: "2026-06-03T12:00:00.000Z",
        createdAt: "2026-06-02T08:00:00.000Z",
        repo: "org/beta",
      },
    ];
    const taskStore = new RecordedTaskStoreClient(repoTasks, []);
    const admin = new RecordedAdminMetricsClient(CRON_STATS);
    const provider = new TaskStoreProvider(taskStore, admin, CLOCK);

    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    expect(t.results[0][colIndex(t, "tasks_completed")]).toBe(2);
  });

  test("readiness: forwards the change window, caches per window, passes the catalogue through", async () => {
    const catalogue = {
      version: 2,
      levels: [{ level: 1, question: "Can an agent find its way around?" }],
      checks: [],
      systemCrons: [],
      owners: [],
    };
    const counting = new CallCountingTaskStoreClient(
      new RecordedTaskStoreClient(
        [],
        [],
        [],
        [],
        [],
        undefined,
        true,
        catalogue,
      ),
    );
    const provider = new TaskStoreProvider(
      counting,
      new RecordedAdminMetricsClient(CRON_STATS),
      CLOCK,
    );
    expect((await provider.readiness(OWN_SCOPE, 7)).changeWindowDays).toBe(7);
    await provider.readiness(OWN_SCOPE, 7);
    expect((await provider.readiness(OWN_SCOPE)).changeWindowDays).toBe(30);
    await provider.readiness(OWN_SCOPE, 90);
    expect(counting.count("getReadinessSummary")).toBe(3);
    expect(counting.calls.map((c) => c.params)).toEqual([
      { changeWindowDays: 7 },
      { changeWindowDays: 30 },
      { changeWindowDays: 90 },
    ]);
    expect(await provider.readinessCatalogue(OWN_SCOPE)).toEqual(catalogue);
    await provider.readinessCatalogue(OWN_SCOPE);
    expect(counting.count("getReadinessCatalogue")).toBe(1);
  });

  test("coalescing cache: summary + trends in the same request share one listTasks() call", async () => {
    const counting = new CountingTaskStoreClient(
      new RecordedTaskStoreClient(TASKS, PRS),
    );
    const admin = new RecordedAdminMetricsClient(CRON_STATS);
    const provider = new TaskStoreProvider(counting, admin, CLOCK);

    // Both kinds resolve the same default range → same window → their
    // concurrent tasks(win) calls should coalesce into a single listTasks()
    // call against the underlying client.
    const [summaryTable] = await Promise.all([
      provider.query({ ...OWN_SCOPE, kind: "summary", range: RANGE }),
      provider.query({
        ...OWN_SCOPE,
        kind: "trends",
        range: RANGE,
        groupBy: "day",
      }),
    ]);

    expect(counting.listTasksCallCount).toBe(1);

    // Correctness is unaffected by the cache — computed values still match
    // what a non-coalesced call would produce.
    expect(
      summaryTable.results[0][colIndex(summaryTable, "tasks_completed")],
    ).toBe(2);
  });

  describe("trends grouping", () => {
    const periods = async (groupBy: "hour" | "day" | "week") => {
      const t = await buildProvider().query({
        ...OWN_SCOPE,
        kind: "trends",
        range: RANGE,
        groupBy,
      });
      return t.results.map((r) => r[colIndex(t, "period")]);
    };

    test("hour grouping returns dashboard-timezone hour buckets", async () => {
      const p = (await periods("hour")) as string[];
      expect(p.length).toBeGreaterThan(3);
      for (const k of p) expect(k).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:00$/);
      // QS-1.1 started 2026-06-02T08:00Z = 01:00 Pacific (UTC-7).
      expect(p).toContain("2026-06-02T01:00");
    });

    test("week grouping returns Monday-anchored week buckets", async () => {
      // All in-range fixture activity falls in the week of Mon 2026-06-01.
      expect(await periods("week")).toEqual(["2026-06-01"]);
    });

    test("day grouping is unchanged", async () => {
      const p = (await periods("day")) as string[];
      for (const k of p) expect(k).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(p).toContain("2026-06-02");
      expect(p).toContain("2026-06-03");
    });
  });
});
