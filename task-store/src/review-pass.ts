/**
 * task-store/src/review-pass.ts
 *
 * Pure rules for one review pass on a PR (quality-recording-2.1): the input
 * shape POST /prs/:id/review-passes accepts, the pass key that makes the write
 * idempotent, and the cross-field checks the request schema cannot express.
 *
 * A pass is keyed by the PR record plus the reviewed commit, or the review
 * cycle number when no commit is known. Re-sending the same pass replaces its
 * rows; a review at a new commit is a new pass.
 */

/** Upper bounds on one pass's request body. */
export const MAX_REVIEW_PASS_OUTCOMES = 50;
export const MAX_REVIEW_PASS_FINDINGS = 500;
/** Cap on one finding's original (pre-rewrite) text, in characters. */
export const MAX_ORIGINAL_TEXT_LENGTH = 10000;

/** Bounds on the sibling-usage fields (review-siblings-safe-rollout-1.2). */
export const MAX_SIBLING_REPOS = 50;
export const MAX_SIBLING_REPO_LENGTH = 200;
export const MAX_SIBLING_TEXT_LENGTH = 500;
export const MAX_SCAN_DURATION_MS = 3_600_000;

/** Bounds on a finding's category (free-form short string). */
export const MAX_FINDING_CATEGORY_LENGTH = 100;

/** Severities a reviewer reports, highest first. */
export const REVIEW_FINDING_SEVERITIES = [
  "critical",
  "important",
  "suggestion",
] as const;
export type ReviewFindingSeverity = (typeof REVIEW_FINDING_SEVERITIES)[number];

/** The verifier's judgment of whether the task's text named a finding. */
export const REVIEW_FINDING_CRITERIA_COVERAGES = [
  "named",
  "not_named",
  "no_task",
] as const;
export type ReviewFindingCriteriaCoverage =
  (typeof REVIEW_FINDING_CRITERIA_COVERAGES)[number];

export const REVIEW_VERDICTS = [
  "APPROVE",
  "COMMENT",
  "REQUEST_CHANGES",
] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** `unverified` = the verifier did not run or failed. */
export const REVIEW_FINDING_VERIFICATIONS = [
  "verified",
  "dropped",
  "unverified",
] as const;
export type ReviewFindingVerificationValue =
  (typeof REVIEW_FINDING_VERIFICATIONS)[number];

/** One configured reviewer's result in a pass. Zero is stored as zero. */
export interface ReviewerOutcomeInput {
  reviewerType: string;
  /** The model the review command resolved for the dispatch; null if unknown. */
  model?: string | null;
  /** Merged findings naming the reviewer. */
  returnedCount: number;
  /** Of those, findings that survived verification. */
  survivedCount: number;
  /** Of those, findings posted after the confidence floor and cap. */
  postedCount: number;
  /** Sibling repos this reviewer opened; omitted = none recorded. */
  siblingsOpened?: string[];
}

/** One merged finding in a pass, naming every reviewer that raised it. */
export interface ReviewFindingInput {
  reviewers: string[];
  verification: ReviewFindingVerificationValue;
  posted: boolean;
  file?: string | null;
  line?: number | null;
  title: string;
  /**
   * The finding's text before it was rewritten for privacy. May hold private
   * code: returned only by GET /prs/:id/review-passes, never logged.
   */
  originalText?: string | null;
  /** GitHub id of the posted comment, when posted. */
  commentId?: string | null;
  /** True when the finding is advisory; omitted = false. */
  advisory?: boolean;
  /** Sibling repos the finding relied on; omitted = none. */
  siblingsRelied?: string[];
  /** GraphQL node id of the review thread of the posted inline comment. Omitted = null. */
  threadId?: string | null;
  /** After the duplicate merge: the highest severity in the group. Omitted = null. */
  severity?: ReviewFindingSeverity | null;
  /** Category of the member whose severity was kept; stored as given. Omitted = null. */
  category?: string | null;
  /** 0-100, the group's highest confidence. Omitted = null. */
  confidence?: number | null;
  /** Whether the linked task's criteria named the finding (a judgment). Omitted = null. */
  criteriaCoverage?: ReviewFindingCriteriaCoverage | null;
}

export interface ReviewPassKeyInput {
  commitSha?: string | null;
  reviewCycle?: number | null;
}

export interface ReviewPassInput extends ReviewPassKeyInput {
  verdict: ReviewVerdict;
  /** Findings after merge and verification. */
  totalFindings: number;
  /** Sibling mode for the pass; stored on every outcome row. */
  siblingMode?: string | null;
  /** Sibling repos offered to the reviewers. */
  siblingsOffered?: string[];
  /** Private-detail scan status, its reason and duration. */
  privateScanStatus?: string | null;
  privateScanReason?: string | null;
  privateScanDurationMs?: number | null;
  /** Plugin stamp of the run; stored on every outcome row, first write wins. */
  pluginVersion?: string | null;
  stampModel?: string | null;
  outcomes: ReviewerOutcomeInput[];
  findings: ReviewFindingInput[];
}

/**
 * The pass key: `commit:<sha>` when a commit is given (it wins over the
 * cycle), else `cycle:<n>`; null when neither is given.
 */
export function reviewPassKey(input: ReviewPassKeyInput): string | null {
  if (input.commitSha) return `commit:${input.commitSha}`;
  if (typeof input.reviewCycle === "number") {
    return `cycle:${input.reviewCycle}`;
  }
  return null;
}

/**
 * Cross-field checks beyond the request schema. Returns the first problem as
 * a 400 message, or null when the pass is well formed.
 */
export function reviewPassInputError(input: ReviewPassInput): string | null {
  if (reviewPassKey(input) === null) {
    return "a review pass needs commitSha or reviewCycle";
  }
  if (input.outcomes.length === 0) {
    return "outcomes must name at least one reviewer";
  }
  const seen = new Set<string>();
  for (const outcome of input.outcomes) {
    if (seen.has(outcome.reviewerType)) {
      return `reviewer '${outcome.reviewerType}' appears more than once in outcomes`;
    }
    seen.add(outcome.reviewerType);
  }
  for (const [i, finding] of input.findings.entries()) {
    if (finding.reviewers.length === 0) {
      return `findings[${i}].reviewers must name at least one reviewer`;
    }
    if (new Set(finding.reviewers).size !== finding.reviewers.length) {
      return `findings[${i}].reviewers names a reviewer more than once`;
    }
  }
  return null;
}
