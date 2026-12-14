/**
 * metrics/src/lib/stage-metrics.unit.test.ts
 * Unit: stage-number helpers. Unavailable numbers are null, never 0.
 */

import { describe, expect, test } from "bun:test";
import {
  averageNumber,
  computeStageNumbers,
  countNumber,
  hoursBetween,
  shareNumber,
  spanHours,
  TIME_TO_REVIEW_NOTE,
  unavailable,
} from "./stage-metrics.ts";
import type { StagePrRecord, StageTaskRecord } from "./task-store-client.ts";

describe("number builders", () => {
  test("unavailable is null with null parts, never 0", () => {
    expect(unavailable("share")).toEqual({
      value: null,
      unit: "share",
      numerator: null,
      denominator: null,
    });
  });

  test("shareNumber carries numerator and denominator; empty denominator is null", () => {
    expect(shareNumber(1, 4)).toMatchObject({
      value: 0.25,
      numerator: 1,
      denominator: 4,
    });
    expect(shareNumber(0, 0).value).toBeNull();
    expect(shareNumber(0, 3).value).toBe(0);
  });

  test("averageNumber is null for no values", () => {
    expect(averageNumber([]).value).toBeNull();
    expect(averageNumber([1, 2]).value).toBe(1.5);
  });

  test("countNumber is a plain count", () => {
    expect(countNumber(0)).toMatchObject({ value: 0, unit: "count" });
  });
});

describe("hoursBetween / spanHours", () => {
  test("hours between two timestamps", () => {
    expect(hoursBetween("2026-06-01T00:00:00Z", "2026-06-01T03:00:00Z")).toBe(
      3,
    );
  });

  test("missing, invalid or negative spans are skipped", () => {
    expect(hoursBetween(null, "2026-06-01T00:00:00Z")).toBeNull();
    expect(hoursBetween("nope", "2026-06-01T00:00:00Z")).toBeNull();
    expect(
      hoursBetween("2026-06-02T00:00:00Z", "2026-06-01T00:00:00Z"),
    ).toBeNull();
    expect(
      spanHours(
        [
          { a: "2026-06-01T00:00:00Z", b: "2026-06-01T02:00:00Z" },
          { a: null, b: null },
        ],
        (r) => r.a,
        (r) => r.b,
      ),
    ).toEqual([2]);
  });
});

const task = (o: Partial<StageTaskRecord>): StageTaskRecord => ({
  id: "t",
  status: "done",
  createdAt: "2026-06-09T00:00:00.000Z",
  ...o,
});
const pr = (o: Partial<StagePrRecord>): StagePrRecord => ({
  id: "p",
  repo: "org/a",
  prNumber: 1,
  state: "merged",
  origin: "shipwright",
  createdAt: "2026-06-09T00:00:00.000Z",
  reviewCycles: 1,
  patchCycles: 0,
  ...o,
});

describe("computeStageNumbers", () => {
  const base = {
    specs: [],
    plannedTasks: [],
    prs: [],
    shippedTasks: [],
    from: "2026-06-01T00:00:00.000Z",
    to: "2026-06-30T00:00:00.000Z",
  };

  test("empty inputs: every ratio, average and time is null; counts are 0", () => {
    const n = computeStageNumbers(base);
    expect(n.prd.plannedTasksLinkedToSpec.value).toBeNull();
    expect(n.planSession.cancelledOrBlocked.value).toBeNull();
    expect(n.devTask.zeroCiFixAttempts.value).toBeNull();
    expect(n.devTask.avgCiFixAttempts.value).toBeNull();
    expect(n.review.cleanFirstReview.value).toBeNull();
    expect(n.review.timeToReviewHours.value).toBeNull();
    expect(n.patch.patchRoundsPerPr.value).toBeNull();
    expect(n.patch.blockedAfterRepeatedCiFailures.value).toBeNull();
    expect(n.ship.readyToMergeToMergedHours.value).toBeNull();
    expect(n.ship.mergedToDeployedHours.value).toBeNull();
    expect(n.planSession.tasksPlanned.value).toBe(0);
  });

  test("numbers needing new summaries are always null", () => {
    const n = computeStageNumbers({ ...base, plannedTasks: [task({})] });
    expect(n.planSession.editedAfterPlanning.value).toBeNull();
    expect(n.review.findingsPerReview.value).toBeNull();
  });

  test("verification checks: passed over run; skipped/timed-out excluded; missing or empty is null", () => {
    const rows = [
      { checkName: "unit", status: "ran_passed", count: 3 },
      { checkName: "unit", status: "ran_failed", count: 1 },
      { checkName: "e2e", status: "skipped", count: 9 },
      { checkName: "e2e", status: "timed_out", count: 9 },
    ] as const;
    const n = computeStageNumbers({ ...base, verificationChecks: rows });
    expect(n.devTask.verificationChecks).toMatchObject({
      value: 0.75,
      numerator: 3,
      denominator: 4,
    });
    for (const v of [undefined, null, [], [rows[2]]]) {
      const x = computeStageNumbers({
        ...base,
        verificationChecks: v as never,
      });
      expect(x.devTask.verificationChecks.value).toBeNull();
    }
  });

  test("plan and dev numbers", () => {
    const n = computeStageNumbers({
      ...base,
      specs: [
        { id: "s1", createdAt: "2026-06-05T00:00:00.000Z" },
        { id: "s2", createdAt: "2026-05-05T00:00:00.000Z" },
      ],
      plannedTasks: [
        task({ id: "1", specDocumentId: "s1", ciFixAttempts: 0 }),
        task({ id: "2", status: "cancelled", ciFixAttempts: 2 }),
        task({ id: "3", status: "blocked" }),
        task({ id: "4", ciFixAttempts: 1, specDocumentId: "s1" }),
      ],
    });
    expect(n.prd.specsRegistered.value).toBe(1);
    expect(n.prd.plannedTasksLinkedToSpec).toMatchObject({
      numerator: 2,
      denominator: 4,
    });
    expect(n.planSession.tasksPlanned.value).toBe(4);
    expect(n.planSession.cancelledOrBlocked).toMatchObject({
      numerator: 2,
      denominator: 4,
    });
    // ciFix recorded on 3 tasks: 0, 2, 1
    expect(n.devTask.zeroCiFixAttempts).toMatchObject({
      numerator: 1,
      denominator: 3,
    });
    expect(n.devTask.avgCiFixAttempts.value).toBe(1);
  });

  test("review, patch and ship numbers; time to review carries the exactness note", () => {
    const n = computeStageNumbers({
      ...base,
      prs: [
        pr({
          id: "a",
          readyForReviewAt: "2026-06-09T00:00:00.000Z",
          reviewedAt: "2026-06-09T02:00:00.000Z",
          readyForMergeAt: "2026-06-09T03:00:00.000Z",
          mergedAt: "2026-06-09T09:00:00.000Z",
          verdictReview: "pass",
          patchCycles: 0,
        }),
        pr({
          id: "b",
          reviewCycles: 2,
          patchCycles: 2,
          verdictReview: "miss",
          readyForReviewAt: "2026-06-09T00:00:00.000Z",
          reviewedAt: "2026-06-09T04:00:00.000Z",
          consecutiveCiFailureCount: 3,
          lastAutoBlockedAt: "2026-06-09T05:00:00.000Z",
        }),
        pr({ id: "c", verdictReview: "unknown", patchCycles: 1 }),
        pr({ id: "d", origin: "human", verdictReview: "pass" }),
      ],
      shippedTasks: [
        {
          mergedAt: "2026-06-09T00:00:00.000Z",
          deployedAt: "2026-06-09T06:00:00.000Z",
        },
        { mergedAt: "2026-06-09T00:00:00.000Z" },
      ],
    });
    // reviewed shipwright merges: a, b, c; verdicts pass/miss/unknown -> 1 of 2
    expect(n.review.cleanFirstReview).toMatchObject({
      numerator: 1,
      denominator: 2,
    });
    expect(n.review.timeToReviewHours.value).toBe(3);
    expect(n.review.timeToReviewHours.note).toBe(TIME_TO_REVIEW_NOTE);
    expect(n.patch.patchRoundsPerPr.value).toBe(1);
    expect(n.patch.blockedAfterRepeatedCiFailures.value).toBe(1);
    expect(n.ship.readyToMergeToMergedHours.value).toBe(6);
    expect(n.ship.mergedToDeployedHours.value).toBe(6);
  });
});

describe("editedAfterPlanning input", () => {
  const base = {
    specs: [],
    plannedTasks: [],
    prs: [],
    shippedTasks: [],
    from: "2026-06-01T00:00:00.000Z",
    to: "2026-06-30T00:00:00.000Z",
  };

  test("a supplied summary count is shown as a count", () => {
    const n = computeStageNumbers({ ...base, editedAfterPlanning: 3 });
    expect(n.planSession.editedAfterPlanning).toEqual({
      value: 3,
      unit: "count",
      numerator: null,
      denominator: null,
    });
  });

  test("a zero count is shown as 0, not unavailable", () => {
    const n = computeStageNumbers({ ...base, editedAfterPlanning: 0 });
    expect(n.planSession.editedAfterPlanning.value).toBe(0);
  });

  test("a missing summary (undefined or null) is unavailable", () => {
    expect(
      computeStageNumbers({ ...base }).planSession.editedAfterPlanning,
    ).toEqual(unavailable("count"));
    expect(
      computeStageNumbers({ ...base, editedAfterPlanning: null }).planSession
        .editedAfterPlanning,
    ).toEqual(unavailable("count"));
  });
});
