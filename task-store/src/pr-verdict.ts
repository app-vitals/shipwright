/**
 * task-store/src/pr-verdict.ts
 * Pure PR quality verdict rule (quality recording, Feature 3). No I/O: the
 * caller gathers the inputs, this decides the outcome and the three parts.
 *
 * Parts: commits (nothing pushed after open), ci (no CI fix attempts on any
 * linked task), review (no patch cycle after the Shipwright review). Each is
 * pass | miss | unknown; unknown is never counted as a pass or a miss.
 */

export type PrVerdictOutcome =
  | "perfect"
  | "missed"
  | "closed_without_merge"
  | "blank";
export type PrVerdictPartResult = "pass" | "miss" | "unknown";
export type PrVerdictPartName = "commits" | "ci" | "review";

export interface PrVerdictInput {
  /** true when the PR merged; false when it was closed unmerged. */
  merged: boolean;
  commitsAtOpen: number | null | undefined;
  commitsAtMerge: number | null | undefined;
  /** ciFixAttempts of every task linked to the PR (null = not recorded). */
  linkedTaskCiFixAttempts: ReadonlyArray<number | null | undefined>;
  /** Whether Shipwright reviewed the PR. */
  reviewed: boolean;
  patchCycles: number;
}

export interface PrVerdict {
  outcome: PrVerdictOutcome;
  commits: PrVerdictPartResult;
  ci: PrVerdictPartResult;
  review: PrVerdictPartResult;
  missedParts: PrVerdictPartName[];
}

function commitsPart(input: PrVerdictInput): PrVerdictPartResult {
  const { commitsAtOpen, commitsAtMerge } = input;
  if (commitsAtOpen == null || commitsAtMerge == null) return "unknown";
  return commitsAtMerge - commitsAtOpen > 0 ? "miss" : "pass";
}

function ciPart(input: PrVerdictInput): PrVerdictPartResult {
  const attempts = input.linkedTaskCiFixAttempts;
  if (attempts.some((a) => a != null && a >= 1)) return "miss";
  if (attempts.length === 0 || attempts.some((a) => a == null)) {
    return "unknown";
  }
  return "pass";
}

function reviewPart(input: PrVerdictInput): PrVerdictPartResult {
  if (input.patchCycles >= 1) return "miss";
  return input.reviewed ? "pass" : "unknown";
}

export function computePrVerdict(input: PrVerdictInput): PrVerdict {
  const commits = commitsPart(input);
  const ci = ciPart(input);
  const review = reviewPart(input);
  const parts: Array<[PrVerdictPartName, PrVerdictPartResult]> = [
    ["commits", commits],
    ["ci", ci],
    ["review", review],
  ];
  const missedParts = parts.filter(([, r]) => r === "miss").map(([n]) => n);

  let outcome: PrVerdictOutcome;
  if (!input.merged) outcome = "closed_without_merge";
  else if (missedParts.length > 0) outcome = "missed";
  else if (parts.every(([, r]) => r === "pass")) outcome = "perfect";
  else outcome = "blank";

  // A closed-unmerged PR was never delivered, so it carries no missed list.
  return {
    outcome,
    commits,
    ci,
    review,
    missedParts: input.merged ? missedParts : [],
  };
}
