/**
 * task-store/src/ci-results.ts
 * Pure rules for the CI workflow results a PATCH /prs/:id write carries: input
 * validation and the stored shape. One result per repo, commit and workflow
 * name; the verdict comes from ci-verdict.ts, never from the caller.
 */

import {
  type CiConclusion,
  isFailure,
  type Verdict,
  workflowVerdict,
} from "./ci-verdict.ts";

export const CI_PHASES = ["pre_merge", "post_merge"] as const;
export type CiPhaseValue = (typeof CI_PHASES)[number];

export const CI_CLASSIFICATIONS = ["infra-flake", "real-failure"] as const;
export type CiClassification = (typeof CI_CLASSIFICATIONS)[number];

/** Upper bound on one write's batch. */
export const MAX_CI_RESULTS = 200;

export interface CiResultInput {
  commitSha: string;
  workflowName: string;
  phase: CiPhaseValue;
  /** Attempt 1's conclusion; null while it is still running or unread. */
  firstConclusion?: CiConclusion;
  /** The latest attempt's conclusion; null = pending. */
  finalConclusion?: CiConclusion;
  attemptCount: number;
  /** Every attempt's conclusion in order, when read; sharpens the verdict. */
  attemptConclusions?: CiConclusion[];
  classification?: CiClassification | null;
  /** Failed job names; kept only when the final conclusion is a failure. */
  failedJobNames?: string[] | null;
}

/** The row fields a result stores (keys are added by the service). */
export interface NormalizedCiResult {
  commitSha: string;
  workflowName: string;
  phase: CiPhaseValue;
  firstConclusion: string | null;
  finalConclusion: string | null;
  attemptCount: number;
  verdict: Verdict | null;
  classification: CiClassification | null;
  failedJobNames: string[] | null;
}

function isConclusion(v: unknown): boolean {
  return v === undefined || v === null || typeof v === "string";
}

/** First problem with a batch, or null when it is valid. */
export function ciResultsInputError(value: unknown): string | null {
  if (!Array.isArray(value)) return "ciResults must be an array";
  if (value.length > MAX_CI_RESULTS) {
    return `ciResults accepts at most ${MAX_CI_RESULTS} results`;
  }
  const seen = new Set<string>();
  for (const [i, raw] of value.entries()) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const at = `ciResults[${i}]`;
    if (typeof r.commitSha !== "string" || r.commitSha === "") {
      return `${at}.commitSha must be a non-empty string`;
    }
    if (typeof r.workflowName !== "string" || r.workflowName === "") {
      return `${at}.workflowName must be a non-empty string`;
    }
    if (!(CI_PHASES as readonly unknown[]).includes(r.phase)) {
      return `${at}.phase must be one of ${CI_PHASES.join(", ")}`;
    }
    if (!isConclusion(r.firstConclusion) || !isConclusion(r.finalConclusion)) {
      return `${at} conclusions must be strings or null`;
    }
    if (!Number.isInteger(r.attemptCount) || (r.attemptCount as number) < 1) {
      return `${at}.attemptCount must be an integer of at least 1`;
    }
    if (
      r.attemptConclusions !== undefined &&
      (!Array.isArray(r.attemptConclusions) ||
        !r.attemptConclusions.every(isConclusion))
    ) {
      return `${at}.attemptConclusions must be an array of strings or null`;
    }
    if (
      r.classification != null &&
      !(CI_CLASSIFICATIONS as readonly unknown[]).includes(r.classification)
    ) {
      return `${at}.classification must be one of ${CI_CLASSIFICATIONS.join(", ")}`;
    }
    if (
      r.failedJobNames != null &&
      (!Array.isArray(r.failedJobNames) ||
        !r.failedJobNames.every((n) => typeof n === "string"))
    ) {
      return `${at}.failedJobNames must be an array of strings or null`;
    }
    const key = `${r.commitSha}\u0000${r.workflowName}`;
    if (seen.has(key)) {
      return `${at} is a duplicate of an earlier result for the same commit and workflow`;
    }
    seen.add(key);
  }
  return null;
}

/** The stored shape of a valid result, with the derived verdict. */
export function normalizeCiResult(input: CiResultInput): NormalizedCiResult {
  const first = input.firstConclusion ?? null;
  const final = input.finalConclusion ?? null;
  // Without the full list, the later attempts are known only by the latest.
  const attempts = (
    input.attemptConclusions ??
    (input.attemptCount > 1 ? [first, final] : [first])
  ).map((conclusion) => ({ conclusion }));
  const failedJobNames =
    isFailure(final) && Array.isArray(input.failedJobNames)
      ? input.failedJobNames
      : null;
  return {
    commitSha: input.commitSha,
    workflowName: input.workflowName,
    phase: input.phase,
    firstConclusion: first,
    finalConclusion: final,
    attemptCount: input.attemptCount,
    verdict: workflowVerdict(attempts),
    classification: input.classification ?? null,
    failedJobNames,
  };
}
