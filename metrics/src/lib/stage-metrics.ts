/**
 * metrics/src/lib/stage-metrics.ts
 * Pure helpers for the Quality tab's stage-by-stage numbers. No I/O.
 *
 * Every number is a {@link StageNumber}: `value` is null (never 0) when the
 * number is not available, either because its source is not built yet or
 * because its denominator is empty. Ratios carry numerator and denominator so
 * a card can state what it counts.
 */

import type {
  SpecDocumentRecord,
  StagePrRecord,
  StageTaskRecord,
  ReviewPassSummaryRecord,
  VerificationCheckSummaryRow,
} from "./task-store-client.ts";

export type StageNumberUnit = "count" | "share" | "average" | "hours";

export interface StageNumber {
  /** The number, or null when not available. Never 0 standing in for "unknown". */
  value: number | null;
  unit: StageNumberUnit;
  /** Ratios and averages: the counted part. Null when not available. */
  numerator: number | null;
  /** Ratios and averages: the population. Null when not available. */
  denominator: number | null;
  /** Caveat the card must show beside the number. */
  note?: string;
}

/** Consecutive identical CI failures at or above which a PR counts as blocked by them. */
export const REPEATED_CI_FAILURE_THRESHOLD = 2;

export const TIME_TO_REVIEW_NOTE =
  "Exact only for PRs reviewed once: the reviewed time is overwritten on each review cycle, so a PR reviewed more than once is measured to its last review.";

export const REPEATED_CI_FAILURE_NOTE =
  "Counts PRs the loop auto-blocked with at least 2 consecutive identical CI failures; the stored block reason is not relied on.";

const HOUR_MS = 3_600_000;

/** A number that is not available (its source summary does not exist yet). */
export function unavailable(unit: StageNumberUnit, note?: string): StageNumber {
  return {
    value: null,
    unit,
    numerator: null,
    denominator: null,
    ...(note ? { note } : {}),
  };
}

/** A plain count. */
export function countNumber(n: number): StageNumber {
  return { value: n, unit: "count", numerator: null, denominator: null };
}

/** numerator / denominator as a 0-1 share; null when the denominator is 0. */
export function shareNumber(
  numerator: number,
  denominator: number,
): StageNumber {
  if (denominator <= 0) return unavailable("share");
  return {
    value: numerator / denominator,
    unit: "share",
    numerator,
    denominator,
  };
}

/** sum / count; null when there is nothing to average. */
export function averageNumber(
  values: readonly number[],
  unit: "average" | "hours" = "average",
  note?: string,
): StageNumber {
  if (values.length === 0) return unavailable(unit, note);
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    value: sum / values.length,
    unit,
    numerator: sum,
    denominator: values.length,
    ...(note ? { note } : {}),
  };
}

/** Hours from `start` to `end`; null when either is missing/invalid or the span is negative. */
export function hoursBetween(
  start: string | null | undefined,
  end: string | null | undefined,
): number | null {
  if (!start || !end) return null;
  const s = Date.parse(start);
  const e = Date.parse(end);
  if (Number.isNaN(s) || Number.isNaN(e) || e < s) return null;
  return (e - s) / HOUR_MS;
}

/** Hours between two timestamp fields over `rows`, skipping rows that lack either. */
export function spanHours<T>(
  rows: readonly T[],
  start: (row: T) => string | null | undefined,
  end: (row: T) => string | null | undefined,
): number[] {
  const out: number[] = [];
  for (const row of rows) {
    const h = hoursBetween(start(row), end(row));
    if (h !== null) out.push(h);
  }
  return out;
}

export interface StageNumbers {
  prd: { specsRegistered: StageNumber; plannedTasksLinkedToSpec: StageNumber };
  planSession: {
    tasksPlanned: StageNumber;
    cancelledOrBlocked: StageNumber;
    editedAfterPlanning: StageNumber;
  };
  devTask: {
    zeroCiFixAttempts: StageNumber;
    avgCiFixAttempts: StageNumber;
    verificationChecks: StageNumber;
  };
  review: {
    cleanFirstReview: StageNumber;
    timeToReviewHours: StageNumber;
    findingsPerReview: StageNumber;
  };
  patch: {
    patchRoundsPerPr: StageNumber;
    blockedAfterRepeatedCiFailures: StageNumber;
  };
  ship: {
    readyToMergeToMergedHours: StageNumber;
    mergedToDeployedHours: StageNumber;
  };
}

export interface StageInputs {
  /** Registered specs. */
  specs: readonly SpecDocumentRecord[];
  /** Dev tasks created in range. */
  plannedTasks: readonly StageTaskRecord[];
  /** PRs in range. */
  prs: readonly StagePrRecord[];
  /** Tasks with merge and deploy times, anchored to the range. */
  shippedTasks: ReadonlyArray<{
    mergedAt?: string | null;
    deployedAt?: string | null;
  }>;
  /** Review-pass summary; null/undefined when it could not be read. */
  reviewPasses?: ReviewPassSummaryRecord | null;
  /**
   * Verification-check summary rows for the range, or null when the summary
   * could not be read (the number is then not available).
   */
  verificationChecks?: readonly VerificationCheckSummaryRow[] | null;
  /** Range start/end (ISO), used to count specs registered in range. */
  from: string;
  to: string;
  /**
   * Tasks edited after planning in range, from the task store's summary.
   * Null or absent (summary missing or its call failed) is unavailable.
   */
  editedAfterPlanning?: number | null;
}

const inRange = (iso: string | null | undefined, from: string, to: string) => {
  if (!iso) return false;
  const t = Date.parse(iso);
  return t >= Date.parse(from) && t <= Date.parse(to);
};

/** Merged Shipwright PRs reviewed at least once: the population of the review/patch numbers. */
function reviewedMerges(prs: readonly StagePrRecord[]): StagePrRecord[] {
  return prs.filter(
    (p) =>
      p.state === "merged" &&
      p.origin === "shipwright" &&
      (p.reviewCycles ?? 0) >= 1,
  );
}

/** Findings returned per review pass; not available when the summary is missing or has no passes. */
function findingsPerReview(
  summary: ReviewPassSummaryRecord | null | undefined,
): StageNumber {
  if (!summary) return unavailable("average");
  const passes = summary.reviewers.reduce((a, r) => a + r.passes, 0);
  if (passes <= 0) return unavailable("average");
  const returned = summary.reviewers.reduce((a, r) => a + r.returned, 0);
  return {
    value: returned / passes,
    unit: "average",
    numerator: returned,
    denominator: passes,
  };
}

/**
 * Verification checks passed out of checks run. A check ran when its status is
 * ran_passed or ran_failed (skipped and timed-out checks did not complete).
 * Null rows (summary unreadable) or no checks run: not available, never 0.
 */
export function verificationChecksNumber(
  rows: readonly VerificationCheckSummaryRow[] | null | undefined,
): StageNumber {
  if (!rows) return unavailable("share");
  let passed = 0;
  let run = 0;
  for (const r of rows) {
    if (r.status === "ran_passed") passed += r.count;
    if (r.status === "ran_passed" || r.status === "ran_failed") run += r.count;
  }
  return shareNumber(passed, run);
}

/** Compute every stage number the existing lists can supply. */
export function computeStageNumbers(input: StageInputs): StageNumbers {
  const {
    plannedTasks,
    prs,
    specs,
    shippedTasks,
    from,
    to,
    editedAfterPlanning,
  } = input;

  const withSpec = plannedTasks.filter((t) => !!t.specDocumentId).length;
  const cancelledOrBlocked = plannedTasks.filter(
    (t) => t.status === "cancelled" || t.status === "blocked",
  ).length;

  // Dev task: tasks with a recorded CI fix attempt count (null = not recorded).
  const ciFix = plannedTasks
    .map((t) => t.ciFixAttempts)
    .filter((n): n is number => typeof n === "number");

  const reviewed = reviewedMerges(prs);
  // Clean first review (verdict part): pass over pass+miss; unknown/blank excluded.
  const verdicts = reviewed
    .map((p) => p.verdictReview)
    .filter((v) => v === "pass" || v === "miss");
  const reviewPass = verdicts.filter((v) => v === "pass").length;

  const timeToReview = spanHours(
    prs,
    (p) => p.readyForReviewAt,
    (p) => p.reviewedAt,
  );

  const patchRounds = reviewed.map((p) => p.patchCycles ?? 0);
  const repeatedCiBlocked = prs.filter(
    (p) =>
      !!p.lastAutoBlockedAt &&
      (p.consecutiveCiFailureCount ?? 0) >= REPEATED_CI_FAILURE_THRESHOLD,
  ).length;

  const mergedPrs = prs.filter((p) => p.state === "merged");

  return {
    prd: {
      specsRegistered: countNumber(
        specs.filter((s) => inRange(s.createdAt, from, to)).length,
      ),
      plannedTasksLinkedToSpec: shareNumber(withSpec, plannedTasks.length),
    },
    planSession: {
      tasksPlanned: countNumber(plannedTasks.length),
      cancelledOrBlocked: shareNumber(cancelledOrBlocked, plannedTasks.length),
      editedAfterPlanning:
        typeof editedAfterPlanning === "number"
          ? countNumber(editedAfterPlanning)
          : unavailable("count"),
    },
    devTask: {
      zeroCiFixAttempts: shareNumber(
        ciFix.filter((n) => n === 0).length,
        ciFix.length,
      ),
      avgCiFixAttempts: averageNumber(ciFix),
      verificationChecks: verificationChecksNumber(input.verificationChecks),
    },
    review: {
      cleanFirstReview: shareNumber(reviewPass, verdicts.length),
      timeToReviewHours: averageNumber(
        timeToReview,
        "hours",
        TIME_TO_REVIEW_NOTE,
      ),
      findingsPerReview: findingsPerReview(input.reviewPasses),
    },
    patch: {
      patchRoundsPerPr: averageNumber(patchRounds),
      blockedAfterRepeatedCiFailures:
        prs.length === 0
          ? unavailable("count", REPEATED_CI_FAILURE_NOTE)
          : {
              ...countNumber(repeatedCiBlocked),
              note: REPEATED_CI_FAILURE_NOTE,
            },
    },
    ship: {
      readyToMergeToMergedHours: averageNumber(
        spanHours(
          mergedPrs,
          (p) => p.readyForMergeAt,
          (p) => p.mergedAt,
        ),
        "hours",
      ),
      mergedToDeployedHours: averageNumber(
        spanHours(
          shippedTasks,
          (t) => t.mergedAt,
          (t) => t.deployedAt,
        ),
        "hours",
      ),
    },
  };
}
