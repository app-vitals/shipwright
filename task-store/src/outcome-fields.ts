/**
 * task-store/src/outcome-fields.ts
 * Pure derivation of the PR outcome fields (quality recording): mainGreen,
 * held, strictPerfect and coverageLinesDelta. No DB access; the clock and the
 * coverage inputs are passed in. Unknown is never reported as a pass.
 */

import type { PrVerdictOutcome } from "./pr-verdict.ts";

/** Days after merge before a PR can be judged as having "held". */
export const HELD_WINDOW_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type MainGreen = "pass" | "miss" | "unknown";

/**
 * Whether the default branch was green when the PR merged: `baseRed === false`
 * is a pass, `true` a miss, anything not recorded is `unknown`.
 */
export function mainGreen(baseRed: boolean | null | undefined): MainGreen {
  if (baseRed === true) return "miss";
  if (baseRed === false) return "pass";
  return "unknown";
}

export interface HeldInput {
  /** Merge time; null/undefined for an unmerged PR. */
  mergedAt: Date | null | undefined;
  /** Count of defects linked to the PR; null/undefined when not known. */
  linkedDefects: number | null | undefined;
  mainGreen: MainGreen;
  now: Date;
}

/**
 * Whether the PR "held" (no linked defects, main not broken by it).
 *
 * - `null` when unmerged, or until {@link HELD_WINDOW_DAYS} have elapsed since
 *   merge (exactly 30 days counts as elapsed).
 * - After the window: `false` when mainGreen is `miss` or linkedDefects > 0;
 *   `true` when linkedDefects is 0 (and mainGreen is not `miss`); `null` when
 *   linkedDefects is unknown and mainGreen is not `miss`.
 */
export function held(input: HeldInput): boolean | null {
  const { mergedAt, linkedDefects, now } = input;
  if (mergedAt == null) return null;
  if (now.getTime() - mergedAt.getTime() < HELD_WINDOW_DAYS * MS_PER_DAY) {
    return null;
  }
  if (input.mainGreen === "miss") return false;
  if (linkedDefects == null) return null;
  return linkedDefects === 0;
}

export interface StrictPerfectInput {
  verdictOutcome: PrVerdictOutcome | null | undefined;
  mainGreen: MainGreen;
  held: boolean | null;
  /** Friction counts; null/undefined means unknown, not zero. */
  frictionCounts: {
    ciFailures: number | null | undefined;
    changeRequests: number | null | undefined;
  };
}

/**
 * `true` only when the verdict is perfect, main was green, the PR held and
 * there was no friction. `false` as soon as any of those is a known failure
 * (these win over unknowns); `null` when nothing failed but something is
 * unknown, or when there is no verdict.
 */
export function strictPerfect(input: StrictPerfectInput): boolean | null {
  const { verdictOutcome, frictionCounts } = input;
  if (verdictOutcome == null || verdictOutcome === "blank") return null;
  const { ciFailures, changeRequests } = frictionCounts;
  if (
    verdictOutcome === "missed" ||
    verdictOutcome === "closed_without_merge" ||
    input.mainGreen === "miss" ||
    input.held === false ||
    (ciFailures != null && ciFailures > 0) ||
    (changeRequests != null && changeRequests > 0)
  ) {
    return false;
  }
  if (
    verdictOutcome === "perfect" &&
    input.mainGreen === "pass" &&
    input.held === true &&
    ciFailures === 0 &&
    changeRequests === 0
  ) {
    return true;
  }
  return null;
}

/**
 * Merge-time coverage percent minus the latest earlier default-branch
 * percent (may be negative); `null` when either is missing.
 */
export function coverageLinesDelta(
  atMerge: number | null | undefined,
  priorDefaultBranch: number | null | undefined,
): number | null {
  if (atMerge == null || priorDefaultBranch == null) return null;
  return atMerge - priorDefaultBranch;
}

export interface OutcomeFieldsInput {
  verdictOutcome: PrVerdictOutcome | null | undefined;
  mergedAt: Date | null | undefined;
  baseRed: boolean | null | undefined;
  linkedDefects: number | null | undefined;
  frictionCounts: StrictPerfectInput["frictionCounts"];
  coverageAtMerge: number | null | undefined;
  priorDefaultBranchCoverage: number | null | undefined;
  now: Date;
}

export interface OutcomeFields {
  mainGreen: MainGreen | null;
  held: boolean | null;
  strictPerfect: boolean | null;
  coverageLinesDelta: number | null;
}

/** Composes the four derivations; all null for a PR with no verdict. */
export function deriveOutcomeFields(input: OutcomeFieldsInput): OutcomeFields {
  if (input.verdictOutcome == null || input.verdictOutcome === "blank") {
    return {
      mainGreen: null,
      held: null,
      strictPerfect: null,
      coverageLinesDelta: null,
    };
  }
  const green = mainGreen(input.baseRed);
  const heldValue = held({
    mergedAt: input.mergedAt,
    linkedDefects: input.linkedDefects,
    mainGreen: green,
    now: input.now,
  });
  return {
    mainGreen: green,
    held: heldValue,
    strictPerfect: strictPerfect({
      verdictOutcome: input.verdictOutcome,
      mainGreen: green,
      held: heldValue,
      frictionCounts: input.frictionCounts,
    }),
    coverageLinesDelta: coverageLinesDelta(
      input.coverageAtMerge,
      input.priorDefaultBranchCoverage,
    ),
  };
}
