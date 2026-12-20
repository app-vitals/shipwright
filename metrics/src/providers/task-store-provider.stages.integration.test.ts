/**
 * metrics/src/providers/task-store-provider.stages.integration.test.ts
 * Integration: the stage numbers over recorded task-store data, and the
 * request budget (list reads only, none per task or per PR), asserted on the
 * call-counting recorded client.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { TaskStoreClientError } from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };

// Clock 2026-06-10T12:00Z; "7d" window starts 2026-06-04T07:00Z.
type Row = Record<string, unknown>;
const tasks = [
  {
    id: "T-1",
    status: "deployed",
    repo: "org/alpha",
    accountId: "a1",
    kind: "dev",
    createdAt: "2026-06-08T00:00:00.000Z",
    mergedAt: "2026-06-09T00:00:00.000Z",
    deployedAt: "2026-06-09T04:00:00.000Z",
    ciFixAttempts: 0,
    specDocumentId: "s1",
  },
  {
    id: "T-2",
    status: "done",
    repo: "org/alpha",
    accountId: "a1",
    kind: "dev",
    createdAt: "2026-06-08T01:00:00.000Z",
    completedAt: "2026-06-09T01:00:00.000Z",
    ciFixAttempts: 2,
  },
  {
    id: "T-3",
    status: "cancelled",
    repo: "org/alpha",
    accountId: "a1",
    kind: "dev",
    createdAt: "2026-06-08T02:00:00.000Z",
  },
  {
    id: "T-4",
    status: "done",
    repo: "org/beta",
    accountId: "a2",
    kind: "dev",
    createdAt: "2026-06-08T03:00:00.000Z",
    completedAt: "2026-06-09T01:00:00.000Z",
    ciFixAttempts: 1,
  },
] as Row[];
const prs = [
  {
    id: "p1",
    repo: "org/alpha",
    accountId: "a1",
    prNumber: 1,
    state: "merged",
    origin: "shipwright",
    createdAt: "2026-06-08T00:00:00.000Z",
    mergedAt: "2026-06-09T06:00:00.000Z",
    reviewCycles: 1,
    patchCycles: 0,
    readyForReviewAt: "2026-06-08T01:00:00.000Z",
    reviewedAt: "2026-06-08T03:00:00.000Z",
    readyForMergeAt: "2026-06-09T00:00:00.000Z",
    verdictReview: "pass",
  },
  {
    id: "p2",
    repo: "org/alpha",
    accountId: "a1",
    prNumber: 2,
    state: "merged",
    origin: "shipwright",
    createdAt: "2026-06-08T00:00:00.000Z",
    mergedAt: "2026-06-09T08:00:00.000Z",
    reviewCycles: 2,
    patchCycles: 2,
    verdictReview: "miss",
    consecutiveCiFailureCount: 2,
    lastAutoBlockedAt: "2026-06-08T12:00:00.000Z",
  },
  {
    id: "p3",
    repo: "org/beta",
    accountId: "a2",
    prNumber: 3,
    state: "merged",
    origin: "shipwright",
    createdAt: "2026-06-08T00:00:00.000Z",
    mergedAt: "2026-06-09T08:00:00.000Z",
    reviewCycles: 1,
    patchCycles: 0,
    verdictReview: "pass",
  },
] as Row[];
const specs = [
  {
    id: "s1",
    repo: "org/alpha",
    accountId: "a1",
    createdAt: "2026-06-07T00:00:00.000Z",
  },
  {
    id: "s2",
    repo: "org/alpha",
    accountId: "a1",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "s3",
    repo: "org/beta",
    accountId: "a2",
    createdAt: "2026-06-07T00:00:00.000Z",
  },
];

const reviewPasses = {
  reviewers: [
    {
      reviewerType: "a",
      passes: 2,
      returned: 5,
      survived: 3,
      posted: 3,
      caughtAlone: 1,
      alsoRaised: 1,
    },
    {
      reviewerType: "b",
      passes: 2,
      returned: 3,
      survived: 2,
      posted: 2,
      caughtAlone: 0,
      alsoRaised: 1,
    },
  ],
};

const checks: Array<{ checkName: string; status: string; count: number }> = [
  { checkName: "lint", status: "ran_passed", count: 6 },
  { checkName: "unit", status: "ran_passed", count: 5 },
  { checkName: "unit", status: "ran_failed", count: 2 },
  { checkName: "e2e", status: "skipped", count: 4 },
  { checkName: "e2e", status: "timed_out", count: 1 },
];

function setup(
  account?: string,
  summary = checks,
  repo?: string,
  failSummary = false,
) {
  const recorded = new RecordedTaskStoreClient(
    tasks as never,
    prs as never,
    [],
    [],
    [],
    undefined,
    true,
    undefined,
    [],
    2,
    [],
    reviewPasses,
    specs,
    [...summary] as never,
  );
  if (failSummary) {
    recorded.getReviewPassSummary = async () => {
      throw new Error("summary unavailable");
    };
  }
  const store = new CallCountingTaskStoreClient(recorded);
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
    repo,
    0,
    account,
  );
  return { store, provider };
}

describe("TaskStoreProvider.stages", () => {
  test("one account: the table's numbers over recorded data", async () => {
    const { provider } = setup("a1");
    const { stages } = await provider.stages(OWN_SCOPE, "7d");
    expect(stages.prd.specsRegistered.value).toBe(1);
    expect(stages.prd.plannedTasksLinkedToSpec).toMatchObject({
      numerator: 1,
      denominator: 3,
    });
    expect(stages.planSession.tasksPlanned.value).toBe(3);
    expect(stages.planSession.cancelledOrBlocked).toMatchObject({
      numerator: 1,
      denominator: 3,
    });
    expect(stages.devTask.zeroCiFixAttempts).toMatchObject({
      numerator: 1,
      denominator: 2,
    });
    expect(stages.devTask.avgCiFixAttempts.value).toBe(1);
    expect(stages.review.cleanFirstReview).toMatchObject({
      numerator: 1,
      denominator: 2,
    });
    expect(stages.review.timeToReviewHours.value).toBe(2);
    expect(stages.patch.patchRoundsPerPr.value).toBe(1);
    expect(stages.patch.blockedAfterRepeatedCiFailures.value).toBe(1);
    expect(stages.ship.readyToMergeToMergedHours.value).toBe(6);
    expect(stages.ship.mergedToDeployedHours.value).toBe(4);
  });

  test("numbers needing new summaries are null, never 0", async () => {
    const { stages } = await setup("a1").provider.stages(OWN_SCOPE, "7d");
    expect(stages.planSession.editedAfterPlanning.value).toBeNull();
  });

  test("findings per review: returned over passes from the review-pass summary", async () => {
    const { stages } = await setup("a1").provider.stages(OWN_SCOPE, "7d");
    expect(stages.review.findingsPerReview).toMatchObject({
      value: 2,
      unit: "average",
      numerator: 8,
      denominator: 4,
    });
  });

  test("findings per review is not available when the summary read fails", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { stages } = await setup(
        "a1",
        checks,
        undefined,
        true,
      ).provider.stages(OWN_SCOPE, "7d");
      expect(stages.review.findingsPerReview.value).toBeNull();
      expect(stages.review.findingsPerReview.numerator).toBeNull();
      // The rest of the section still loads.
      expect(stages.planSession.tasksPlanned.value).toBe(3);
      // The failure is logged, not swallowed silently.
      expect(warn).toHaveBeenCalledWith(
        "[metrics] stages: review pass summary unavailable",
        expect.objectContaining({
          event: "stages_review_pass_summary_read_failed",
          error: "summary unavailable",
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("findings per review is not available when the summary has no passes", async () => {
    const { computeStageNumbers } = await import("../lib/stage-metrics.ts");
    const n = computeStageNumbers({
      specs: [],
      plannedTasks: [],
      prs: [],
      shippedTasks: [],
      reviewPasses: { reviewers: [] },
      from: "2026-06-01T00:00:00Z",
      to: "2026-06-02T00:00:00Z",
    });
    expect(n.review.findingsPerReview.value).toBeNull();
  });

  test("verification checks: passed out of run, skipped and timed-out excluded", async () => {
    const { stages } = await setup("a1").provider.stages(OWN_SCOPE, "7d");
    expect(stages.devTask.verificationChecks).toMatchObject({
      unit: "share",
      numerator: 11,
      denominator: 13,
    });
  });

  test("verification checks: not available when the summary has no runs", async () => {
    const { stages } = await setup("a1", []).provider.stages(OWN_SCOPE, "7d");
    expect(stages.devTask.verificationChecks.value).toBeNull();
    expect(stages.devTask.verificationChecks.numerator).toBeNull();
  });

  test("verification checks: a failing summary read leaves it not available, the rest intact", async () => {
    const { store } = setup("a1");
    const failing = new TaskStoreProvider(
      Object.assign(Object.create(store), {
        getVerificationCheckSummary: async () => {
          throw new Error("summary 500");
        },
      }),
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
      "a1",
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { stages } = await failing.stages(OWN_SCOPE, "7d");
      expect(stages.devTask.verificationChecks.value).toBeNull();
      expect(stages.planSession.tasksPlanned.value).toBe(3);
      // The failure is logged, not swallowed silently.
      expect(warn).toHaveBeenCalledWith(
        "[metrics] stages: verification check summary unavailable",
        expect.objectContaining({
          event: "stages_verification_summary_read_failed",
          error: "summary 500",
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("verification checks: a repo-scoped provider does not read the account-wide summary", async () => {
    const { store, provider } = setup("a1", checks, "org/alpha");
    const { stages } = await provider.stages(OWN_SCOPE, "7d");
    expect(stages.devTask.verificationChecks.value).toBeNull();
    expect(stages.devTask.verificationChecks.numerator).toBeNull();
    expect(store.count("getVerificationCheckSummary")).toBe(0);
    // Repo-scoped numbers are still computed.
    expect(stages.planSession.tasksPlanned.value).toBe(3);
  });

  test("another account is not mixed in; a range with no data yields null ratios", async () => {
    const { provider } = setup("a2");
    const { stages } = await provider.stages(OWN_SCOPE, "7d");
    expect(stages.planSession.tasksPlanned.value).toBe(1);
    const empty = await provider.stages(OWN_SCOPE, {
      from: "2025-01-01",
      to: "2025-01-02",
    });
    expect(empty.stages.prd.plannedTasksLinkedToSpec.value).toBeNull();
    expect(empty.stages.ship.mergedToDeployedHours.value).toBeNull();
  });

  test("loading the stage section issues only list reads, none per task or per PR", async () => {
    const { store, provider } = setup("a1");
    await provider.stages(OWN_SCOPE, "7d");
    expect(store.count("listStageTasks")).toBe(1);
    expect(store.count("listStagePrs")).toBe(1);
    expect(store.count("listSpecs")).toBe(1);
    expect(store.count("listTasks")).toBe(1);
    expect(store.count("getReviewPassSummary")).toBe(1);
    expect(store.count("getEditedAfterPlanning")).toBe(1);
    // Nothing else: no read scales with the number of tasks or PRs.
    expect(store.count("getVerificationCheckSummary")).toBe(1);
    expect(store.calls.length).toBe(7);
    expect(store.calls.map((c) => c.method).sort()).toEqual([
      "getEditedAfterPlanning",
      "getReviewPassSummary",
      "getVerificationCheckSummary",
      "listSpecs",
      "listStagePrs",
      "listStageTasks",
      "listTasks",
    ]);
  });
});

describe("TaskStoreProvider.stages: edited after planning", () => {
  function editedSetup(
    summary: { editedAfterPlanning: number } | Error | undefined,
    account = "a1",
  ) {
    const store = new CallCountingTaskStoreClient(
      new RecordedTaskStoreClient(
        tasks as never,
        prs as never,
        [],
        [],
        [],
        undefined,
        true,
        undefined,
        [],
        2,
        [],
        undefined,
        specs,
        [],
        summary,
      ),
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

  test("success: the summary count is shown on the plan-session card", async () => {
    const { provider } = editedSetup({ editedAfterPlanning: 4 });
    const { stages } = await provider.stages(OWN_SCOPE, "7d");
    expect(stages.planSession.editedAfterPlanning).toMatchObject({
      value: 4,
      unit: "count",
    });
  });

  test("a zero summary is shown as 0", async () => {
    const { provider } = editedSetup({ editedAfterPlanning: 0 });
    const { stages } = await provider.stages(OWN_SCOPE, "7d");
    expect(stages.planSession.editedAfterPlanning.value).toBe(0);
  });

  test("failure: a failed summary call is unavailable and the route still answers", async () => {
    const { provider } = editedSetup(new Error("task store 500"));
    const { stages } = await provider.stages(OWN_SCOPE, "7d");
    expect(stages.planSession.editedAfterPlanning.value).toBeNull();
    // The rest of the stage numbers are unaffected.
    expect(stages.planSession.tasksPlanned.value).toBe(3);
  });

  test("a missing summary (404) is unavailable", async () => {
    const { provider } = editedSetup(
      new TaskStoreClientError(404, "not found"),
    );
    const { stages } = await provider.stages(OWN_SCOPE, "7d");
    expect(stages.planSession.editedAfterPlanning.value).toBeNull();
  });

  test("one summary request per stages computation, scoped to the range and account", async () => {
    const { store, provider } = editedSetup({ editedAfterPlanning: 4 });
    const res = await provider.stages(OWN_SCOPE, "7d");
    expect(store.count("getEditedAfterPlanning")).toBe(1);
    expect(
      store.calls.find((c) => c.method === "getEditedAfterPlanning"),
    ).toMatchObject({
      params: { accountId: "a1", from: res.from, to: res.to },
    });
  });
});
