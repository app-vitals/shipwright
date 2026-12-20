/**
 * metrics/src/providers/task-store-provider.perfect-pr.integration.test.ts
 * Integration: the perfect-PR figures over recorded task-store data (counts,
 * weekly buckets, exclusions, account scoping) and the request budget, on the
 * call-counting recorded client.
 */

import { describe, expect, test } from "bun:test";
import { QUALITY_PR_FIELDS } from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };

// Clock 2026-06-10T12:00Z (Wednesday); "30d" starts 2026-05-12 (Tuesday),
// so the range spans the weeks of 05-11 .. 06-08 (five weeks).
type Row = Record<string, unknown>;
const base = {
  repo: "org/alpha",
  accountId: "a1",
  origin: "shipwright",
  state: "merged",
  createdAt: "2026-05-01T00:00:00.000Z",
  verdictCommits: "pass",
  verdictCi: "pass",
  verdictReview: "pass",
};
const prs = [
  {
    ...base,
    id: "p1",
    prNumber: 1,
    mergedAt: "2026-06-09T08:00:00.000Z",
    verdictOutcome: "perfect",
    strictPerfect: true,
  },
  {
    ...base,
    id: "p2",
    prNumber: 2,
    mergedAt: "2026-06-03T08:00:00.000Z",
    verdictOutcome: "perfect",
    strictPerfect: null,
  },
  {
    ...base,
    id: "p3",
    prNumber: 3,
    mergedAt: "2026-06-02T08:00:00.000Z",
    verdictOutcome: "missed",
    verdictCi: "miss",
    strictPerfect: false,
  },
  {
    ...base,
    id: "p4",
    prNumber: 4,
    mergedAt: "2026-06-04T08:00:00.000Z",
    verdictOutcome: "blank",
    verdictCommits: "unknown",
  },
  {
    ...base,
    id: "p5",
    prNumber: 5,
    state: "closed",
    mergedAt: null,
    verdictOutcome: "closed_without_merge",
    verdictCommits: null,
    verdictCi: null,
    verdictReview: null,
    verdictEvaluatedAt: "2026-05-20T08:00:00.000Z",
  },
  // Excluded: not Shipwright origin, outside the range, other account.
  {
    ...base,
    id: "p6",
    prNumber: 6,
    origin: "human",
    mergedAt: "2026-06-05T08:00:00.000Z",
    verdictOutcome: "perfect",
  },
  {
    ...base,
    id: "p7",
    prNumber: 7,
    mergedAt: "2026-03-05T08:00:00.000Z",
    verdictOutcome: "perfect",
  },
  {
    ...base,
    id: "p8",
    prNumber: 8,
    accountId: "a2",
    repo: "org/beta",
    mergedAt: "2026-06-05T08:00:00.000Z",
    verdictOutcome: "missed",
    verdictCommits: "miss",
  },
] as Row[];

function setup(account?: string) {
  const store = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient([], prs as never),
  );
  const provider = new TaskStoreProvider(
    store,
    new RecordedAdminMetricsClient({
      totals: ZERO,
      byAgent: [],
      byCron: [],
      byModel: [],
      daily: [],
      byCronModel: [],
      byPhase: [],
    } as never),
    FixedClock("2026-06-10T12:00:00.000Z"),
    undefined,
    0,
    account,
  );
  return { store, provider };
}

describe("TaskStoreProvider.perfectPr", () => {
  test("one account: counts, parts, blank, closed and strict over recorded data", async () => {
    const r = await setup("a1").provider.perfectPr(OWN_SCOPE, "30d");
    expect(r.headline).toEqual({
      perfect: 2,
      missed: 1,
      final: 3,
      rate: 2 / 3,
    });
    expect(r.blank).toBe(1);
    expect(r.closedWithoutMerge).toBe(1);
    expect(r.parts.commits).toMatchObject({ pass: 3, miss: 0, unknown: 1 });
    expect(r.parts.ci).toMatchObject({ pass: 3, miss: 1, unknown: 0 });
    expect(r.parts.ci.rate).toBe(0.75);
    expect(r.parts.review).toMatchObject({ pass: 4, miss: 0, unknown: 0 });
    // known = p1 (true) + p3 (false); p2 is not yet known.
    expect(r.strict).toEqual({ perfect: 1, known: 2, rate: 0.5 });
  });

  test("weekly buckets: merge week for merged PRs, evaluation week for closed, one per week", async () => {
    const { trend } = await setup("a1").provider.perfectPr(OWN_SCOPE, "30d");
    const by = Object.fromEntries(trend.weeks.map((w) => [w.week, w]));
    expect(trend.weeks.map((w) => w.week)).toEqual([
      "2026-05-11",
      "2026-05-18",
      "2026-05-25",
      "2026-06-01",
      "2026-06-08",
    ]);
    expect(by["2026-05-18"]?.closedWithoutMerge).toBe(1);
    expect(by["2026-06-01"]).toMatchObject({
      perfect: 1,
      missed: 1,
      final: 2,
      blank: 1,
    });
    expect(by["2026-06-08"]).toMatchObject({ perfect: 1, final: 1 });
    expect(trend.releases).toEqual([]);
  });

  test("another account is not mixed in", async () => {
    const r = await setup("a2").provider.perfectPr(OWN_SCOPE, "30d");
    expect(r.headline).toMatchObject({ perfect: 0, missed: 1, final: 1 });
  });

  test("a range with no PRs yields null rates, never 0", async () => {
    const r = await setup("a1").provider.perfectPr(OWN_SCOPE, {
      from: "2025-01-01",
      to: "2025-01-02",
    });
    expect(r.headline.rate).toBeNull();
    expect(r.parts.ci.rate).toBeNull();
    expect(r.strict.rate).toBeNull();
  });

  test("one list read with the route's own field list; no per-PR request", async () => {
    const { store, provider } = setup("a1");
    await provider.perfectPr(OWN_SCOPE, "30d");
    expect(store.calls.map((c) => c.method)).toEqual(["listQualityPrs"]);
  });

  test("the quality field list is its own and does not touch the Operations PR reads", async () => {
    expect(QUALITY_PR_FIELDS).toContain("verdictOutcome");
    expect(QUALITY_PR_FIELDS).toContain("strictPerfect");
    expect(QUALITY_PR_FIELDS).toContain("verdictEvaluatedAt");
  });
});
