/**
 * task-store/src/ci-verdict.ts
 * Pure derivation of CI flake verdicts for a workflow: whether a failed first
 * attempt was a flake (a rerun passed), a real failure (reruns failed too), or
 * unknown (no informative rerun). No I/O, no DB access.
 */

/** GitHub check-run conclusion; `null` means the run has not finished. */
export type CiConclusion = string | null;

export interface Attempt {
  conclusion: CiConclusion;
}

export type Verdict = "flake" | "real" | "unknown";

const FAILURE_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
]);

const PASS_CONCLUSION = "success";

export function isFailure(conclusion: CiConclusion): boolean {
  return conclusion !== null && FAILURE_CONCLUSIONS.has(conclusion);
}

function isPass(conclusion: CiConclusion): boolean {
  return conclusion === PASS_CONCLUSION;
}

/**
 * Verdict for one workflow from its attempts, ordered by attempt number
 * (index 0 = attempt 1). `null` when there is nothing to judge: no attempts,
 * or the first attempt did not fail. Otherwise:
 * - any later attempt passed => `flake`
 * - else any later attempt failed => `real`
 * - else `unknown` (no rerun, or reruns only cancelled/skipped/pending)
 */
export function workflowVerdict(attempts: Attempt[]): Verdict | null {
  if (attempts.length === 0) return null;
  const [first, ...later] = attempts;
  if (!isFailure(first.conclusion)) return null;
  if (later.some((a) => isPass(a.conclusion))) return "flake";
  if (later.some((a) => isFailure(a.conclusion))) return "real";
  return "unknown";
}

export interface WorkflowResult {
  phase: "pre_merge" | "post_merge";
  finalConclusion: CiConclusion;
  verdict: Verdict | null;
}

/**
 * Whether the base branch is red after merge. Only post-merge results count.
 * - any post-merge result still pending (`finalConclusion` null) => `null`
 *   (pending takes priority over a real failure)
 * - else `true` if any post-merge failure is not a flake
 * - else `false`
 */
export function baseRedAfterMerge(results: WorkflowResult[]): boolean | null {
  const postMerge = results.filter((r) => r.phase === "post_merge");
  if (postMerge.some((r) => r.finalConclusion === null)) return null;
  return postMerge.some(
    (r) => isFailure(r.finalConclusion) && r.verdict !== "flake",
  );
}
