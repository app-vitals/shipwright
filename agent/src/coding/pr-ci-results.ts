/**
 * agent/src/coding/pr-ci-results.ts
 *
 * Pure rules for the PR-state tick's CI-results pass: the named windows and
 * caps, which workflow runs have their attempts read, and how a run becomes a
 * result for `PATCH /prs/:id` `ciResults`. No I/O — the pass itself lives in
 * pr-state-reconciler.ts next to the merge-count backfill.
 */

/** Wait this long after merge before reading runs, so post-merge runs have started. */
export const CI_SETTLE_WINDOW_MS = 10 * 60 * 1000;
/** After this long a still-pending run is stored as pending and stops blocking the PR. */
export const CI_TIME_CAP_MS = 60 * 60 * 1000;
/** Only PRs merged within this window are examined. */
export const CI_RECENCY_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** Max task-store pages examined per repo per tick. */
export const CI_MAX_PAGES = 4;

/** The fields of a GitHub Actions workflow run this pass reads. */
export interface GhWorkflowRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
}

export type CiPhase = "pre_merge" | "post_merge";

/** One entry of `PATCH /prs/:id` `ciResults`. */
export interface CiResultPayload {
  commitSha: string;
  workflowName: string;
  phase: CiPhase;
  firstConclusion: string | null;
  finalConclusion: string | null;
  attemptCount: number;
  attemptConclusions?: Array<string | null>;
}

/** A run's conclusion; null while it has not completed. */
function finalConclusion(run: GhWorkflowRun): string | null {
  return run.status === "completed" ? run.conclusion : null;
}

/**
 * The run listing shows only the latest attempt, so its attempts are read when
 * that attempt did not succeed or when it is itself a rerun.
 */
export function needsAttemptRead(run: GhWorkflowRun): boolean {
  return finalConclusion(run) !== "success" || run.run_attempt > 1;
}

/** One run per workflow name: the latest (highest id) on the commit. */
export function latestRunPerWorkflow(runs: GhWorkflowRun[]): GhWorkflowRun[] {
  const byName = new Map<string, GhWorkflowRun>();
  for (const run of runs) {
    const seen = byName.get(run.name);
    if (!seen || run.id > seen.id) byName.set(run.name, run);
  }
  return [...byName.values()];
}

/**
 * Build one result. `earlierAttempts` holds the conclusions of attempts
 * 1..run_attempt-1 in order (empty for a first attempt); the latest attempt's
 * conclusion comes from the run itself.
 */
export function buildCiResult(
  run: GhWorkflowRun,
  commitSha: string,
  phase: CiPhase,
  earlierAttempts: Array<string | null>,
): CiResultPayload {
  const final = finalConclusion(run);
  const result: CiResultPayload = {
    commitSha,
    workflowName: run.name,
    phase,
    firstConclusion: earlierAttempts.length > 0 ? earlierAttempts[0] : final,
    finalConclusion: final,
    attemptCount: run.run_attempt,
  };
  if (earlierAttempts.length > 0) {
    result.attemptConclusions = [...earlierAttempts, final];
  }
  return result;
}
