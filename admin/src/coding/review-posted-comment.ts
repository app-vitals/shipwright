/**
 * admin/src/coding/review-posted-comment.ts
 *
 * Posted-comment adherence for review runs, scored from the task store's
 * recorded review pass (`GET /prs/:id/review-passes`): a pass was recorded
 * with a verdict, by the configured reviewers, and every finding marked
 * posted carries the id of its posted comment. Pure functions; the service in
 * dev-task-adherence.ts fetches the pass. No GitHub request is made.
 *
 * Body-text parts (the `Verdict:` lead-in wording, the `Reviewers:` roster
 * block and the `Risk:` line) live only in the posted body, which the task
 * store does not hold, so they read `unmeasured`.
 */

/** The slice of a recorded review pass the scorer reads. */
export interface ReviewPassRecord {
  passKey?: string;
  commitSha?: string | null;
  /** The verdict the review posted (APPROVE | COMMENT). */
  verdict: string;
  /** Private-detail scan status stored on the pass (review step 10.4). */
  privateScanStatus?: string | null;
  outcomes: { reviewerType: string; model?: string | null }[];
  findings: {
    reviewers: string[];
    posted: boolean;
    commentId?: string | null;
  }[];
}

/** Telemetry slice the scorer reads: one reviewer dispatch row. */
export interface ReviewerUsage {
  kind: string;
  name: string;
  invocations: number;
  model?: string | null;
}

/** The pass for a reviewed commit, else the latest (list is oldest first). */
export function selectReviewPass<T extends ReviewPassRecord>(
  passes: T[],
  reviewedCommitSha?: string | null,
): T | null {
  if (reviewedCommitSha) {
    const hit = passes.find((p) => p.commitSha === reviewedCommitSha);
    if (hit) return hit;
  }
  return passes.at(-1) ?? null;
}

export type CheckStatus = "ok" | "missing" | "flagged" | "n/a" | "unmeasured";

export interface PostedCommentFlag {
  check: "verdict" | "reviewers" | "commentId";
  detail: string;
}

export interface ReviewerResult {
  type: string;
  /** Model from run telemetry; the pass outcome's model as fallback. */
  model: string | null;
  modelSource: "telemetry" | "pass" | null;
  dispatched: boolean;
  /** Posted findings naming this reviewer; null when no pass was recorded. */
  findings: number | null;
}

export interface PostedCommentScore {
  mode: "single" | "multi";
  /** False when no review pass was recorded; the check is unmeasured. */
  posted: boolean;
  /** `ran` = a complete pass was recorded; `flagged` = pass with gaps. */
  comment: { status: "ran" | "flagged" | "unmeasured" };
  /** Body-text parts: not held by the task store, so always unmeasured. */
  verdict: { status: CheckStatus; label: string | null };
  roster: { status: CheckStatus; missing: string[] };
  risk: { status: CheckStatus };
  reviewers: ReviewerResult[];
  /** Posted findings; null when no pass was recorded. */
  findingCount: number | null;
  flags: PostedCommentFlag[];
  /** True when a pass was recorded and no check flagged; null otherwise. */
  adherent: boolean | null;
}

export interface ScorePostedInput {
  /** Configured reviewer types (bare), configured order. */
  reviewerTypes: string[];
  usage: ReviewerUsage[];
  pass: ReviewPassRecord | null;
}

function reviewerResults(
  types: string[],
  usage: ReviewerUsage[],
  pass: ReviewPassRecord | null,
): ReviewerResult[] {
  return types.map((type) => {
    const rows = usage.filter((u) => u.kind === "agent" && u.name === type);
    const tModel = rows.find((r) => r.model)?.model ?? null;
    const outcome = pass?.outcomes.find((o) => o.reviewerType === type);
    return {
      type,
      model: tModel ?? outcome?.model ?? null,
      modelSource: tModel ? "telemetry" : outcome?.model ? "pass" : null,
      dispatched: rows.some((r) => r.invocations > 0),
      findings: pass
        ? pass.findings.filter((f) => f.posted && f.reviewers.includes(type))
            .length
        : null,
    };
  });
}

export function scorePostedComment(
  input: ScorePostedInput,
): PostedCommentScore {
  const { reviewerTypes, usage, pass } = input;
  const multi = reviewerTypes.length > 1;
  const reviewers = reviewerResults(reviewerTypes, usage, pass);
  const bodyParts = {
    verdict: { status: "unmeasured" as CheckStatus, label: null },
    roster: { status: "unmeasured" as CheckStatus, missing: [] as string[] },
    risk: { status: "unmeasured" as CheckStatus },
  };
  const mode = multi ? ("multi" as const) : ("single" as const);

  if (!pass) {
    return {
      mode,
      posted: false,
      comment: { status: "unmeasured" },
      ...bodyParts,
      reviewers,
      findingCount: null,
      flags: [],
      adherent: null,
    };
  }

  const flags: PostedCommentFlag[] = [];
  if (!pass.verdict) {
    flags.push({ check: "verdict", detail: "review pass has no verdict" });
  }
  const recorded = new Set(pass.outcomes.map((o) => o.reviewerType));
  const absent = reviewerTypes.filter((t) => !recorded.has(t));
  if (absent.length > 0) {
    flags.push({
      check: "reviewers",
      detail: `review pass has no outcome for: ${absent.join(", ")}`,
    });
  }
  const posted = pass.findings.filter((f) => f.posted);
  const noId = posted.filter((f) => !f.commentId).length;
  if (noId > 0) {
    flags.push({
      check: "commentId",
      detail: `${noId} posted finding(s) carry no comment id`,
    });
  }

  return {
    mode,
    posted: true,
    comment: { status: flags.length === 0 ? "ran" : "flagged" },
    ...bodyParts,
    verdict: { status: "unmeasured", label: pass.verdict || null },
    reviewers,
    findingCount: posted.length,
    flags,
    adherent: flags.length === 0,
  };
}
