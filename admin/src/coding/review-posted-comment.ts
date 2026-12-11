/**
 * admin/src/coding/review-posted-comment.ts
 *
 * Posted-comment adherence for review runs (adherence-platform-3.4): parses
 * the body a review posted (review.md Step 10.5 `Verdict:` lead-in,
 * multi-reviewer.md `Reviewers:` roster block, verdict-folding.md `Risk:`
 * line) and scores it against what the run was configured and expected to
 * post. Pure functions; the service in dev-task-adherence.ts fetches inputs.
 *
 * Single-reviewer runs never post a roster block, so reviewer identity and
 * model come from run telemetry (skill-usage `model`). The "result" signal
 * (finding count) comes from the posted review's inline comments, never from
 * new telemetry.
 */

/** A posted PR review as read back from GitHub / task-store enrichment. */
export interface PostedReview {
  /** Review body as posted. */
  body: string;
  /** GitHub review state (APPROVED | COMMENTED | ...); null when unknown. */
  state?: string | null;
  /** Inline review comment bodies; their count is the finding count. */
  comments: { body: string }[];
  /**
   * Whether RISK_RATING was set for the run (the Risk line is expected only
   * then, on an APPROVE verdict). null/absent = unknown, risk is unmeasured.
   */
  riskRatingSet?: boolean | null;
}

/** Telemetry slice the scorer reads: one reviewer dispatch row. */
export interface ReviewerUsage {
  kind: string;
  name: string;
  invocations: number;
  model?: string | null;
}

export type VerdictLabel = "APPROVE" | "COMMENT";

export interface RosterLine {
  type: string;
  model: string;
  findings: number;
}

export interface ParsedPostedBody {
  verdict: VerdictLabel | null;
  /** null when the body has no `Reviewers:` block. */
  roster: RosterLine[] | null;
  hasRisk: boolean;
}

const VERDICT_LEAD = /^\s*Verdict:\s*(APPROVE|COMMENT)\b/;
const ROSTER_HEADER = /^\s*Reviewers:\s*$/;
const ROSTER_LINE =
  /^\s*-\s+(\S+)\s+\(([^,()]+),\s*(?:(\d+) findings?|no findings)\)\s*$/;
const RISK_LINE = /^\s*Risk:\s*(Low|Medium|High)\b/m;

export function parsePostedBody(body: string): ParsedPostedBody {
  const text = typeof body === "string" ? body : "";
  const verdict = (VERDICT_LEAD.exec(text)?.[1] as VerdictLabel) ?? null;
  const lines = text.split("\n");
  const start = lines.findIndex((l) => ROSTER_HEADER.test(l));
  let roster: RosterLine[] | null = null;
  if (start !== -1) {
    roster = [];
    for (const l of lines.slice(start + 1)) {
      const m = ROSTER_LINE.exec(l);
      if (!m) {
        if (l.trim() === "" && roster.length === 0) continue;
        break;
      }
      roster.push({
        type: m[1],
        model: m[2].trim(),
        findings: m[3] ? Number(m[3]) : 0,
      });
    }
  }
  return { verdict, roster, hasRisk: RISK_LINE.test(text) };
}

/** Reviewer types named by a comment's final `Reported by: a, b` line. */
export function reportedBy(commentBody: string): string[] {
  const m = /^\s*Reported by:\s*(.+?)\s*$/m.exec(commentBody ?? "");
  return m
    ? m[1]
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t !== "")
    : [];
}

export type CheckStatus = "ok" | "missing" | "flagged" | "n/a" | "unmeasured";

export interface PostedCommentFlag {
  check: "verdict" | "roster" | "risk";
  detail: string;
}

export interface ReviewerResult {
  type: string;
  /** Model from run telemetry; roster model as fallback; null if unknown. */
  model: string | null;
  modelSource: "telemetry" | "roster" | null;
  dispatched: boolean;
  /** Posted findings attributed to this reviewer; null when not derivable. */
  findings: number | null;
}

export interface PostedCommentScore {
  mode: "single" | "multi";
  /** False when no posted review was found; comment checks are unmeasured. */
  posted: boolean;
  verdict: { status: CheckStatus; label: VerdictLabel | null };
  roster: { status: CheckStatus; missing: string[] };
  risk: { status: CheckStatus };
  reviewers: ReviewerResult[];
  /** Posted inline findings; null when no posted review. */
  findingCount: number | null;
  flags: PostedCommentFlag[];
  /** True when posted and no check flagged; null when no posted review. */
  adherent: boolean | null;
}

export interface ScorePostedInput {
  /** Configured reviewer types (bare), configured order. */
  reviewerTypes: string[];
  usage: ReviewerUsage[];
  posted: PostedReview | null;
}

function reviewerResults(
  types: string[],
  usage: ReviewerUsage[],
  posted: PostedReview | null,
  parsed: ParsedPostedBody | null,
): ReviewerResult[] {
  const multi = types.length > 1;
  return types.map((type) => {
    const rows = usage.filter((u) => u.kind === "agent" && u.name === type);
    const dispatched = rows.some((r) => r.invocations > 0);
    const tModel = rows.find((r) => r.model)?.model ?? null;
    const rLine = parsed?.roster?.find((r) => r.type === type);
    let findings: number | null = null;
    if (posted) {
      if (!multi) findings = posted.comments.length;
      else
        findings =
          posted.comments.filter((c) => reportedBy(c.body).includes(type))
            .length || (rLine ? rLine.findings : 0);
    }
    return {
      type,
      model: tModel ?? rLine?.model ?? null,
      modelSource: tModel ? "telemetry" : rLine ? "roster" : null,
      dispatched,
      findings,
    };
  });
}

export function scorePostedComment(
  input: ScorePostedInput,
): PostedCommentScore {
  const { reviewerTypes, usage, posted } = input;
  const multi = reviewerTypes.length > 1;
  const parsed = posted ? parsePostedBody(posted.body) : null;
  const reviewers = reviewerResults(reviewerTypes, usage, posted, parsed);
  const flags: PostedCommentFlag[] = [];

  if (!posted || !parsed) {
    return {
      mode: multi ? "multi" : "single",
      posted: false,
      verdict: { status: "unmeasured", label: null },
      roster: { status: multi ? "unmeasured" : "n/a", missing: [] },
      risk: { status: "unmeasured" },
      reviewers,
      findingCount: null,
      flags,
      adherent: null,
    };
  }

  // Verdict lead-in (Step 10.5): must lead the body and agree with the event.
  let verdictStatus: CheckStatus = "ok";
  if (!parsed.verdict) {
    verdictStatus = "missing";
    flags.push({
      check: "verdict",
      detail: "posted body has no leading `Verdict: APPROVE|COMMENT` label",
    });
  } else if (posted.state === "APPROVED" && parsed.verdict !== "APPROVE") {
    verdictStatus = "flagged";
    flags.push({
      check: "verdict",
      detail: `review state APPROVED but body leads with Verdict: ${parsed.verdict}`,
    });
  }

  // Roster block: required only with more than one configured reviewer.
  let rosterStatus: CheckStatus = "n/a";
  let missingRoster: string[] = [];
  if (multi) {
    if (!parsed.roster) {
      rosterStatus = "missing";
      missingRoster = [...reviewerTypes];
      flags.push({
        check: "roster",
        detail: "multi-reviewer body has no `Reviewers:` roster block",
      });
    } else {
      const listed = new Set(parsed.roster.map((r) => r.type));
      missingRoster = reviewerTypes.filter((t) => !listed.has(t));
      if (missingRoster.length > 0) {
        rosterStatus = "flagged";
        flags.push({
          check: "roster",
          detail: `roster has no line for: ${missingRoster.join(", ")}`,
        });
      } else rosterStatus = "ok";
    }
  }

  // Risk line: expected only when RISK_RATING was set and verdict is APPROVE.
  let riskStatus: CheckStatus;
  if (posted.riskRatingSet == null) riskStatus = "unmeasured";
  else if (!posted.riskRatingSet || parsed.verdict !== "APPROVE")
    riskStatus = "n/a";
  else if (parsed.hasRisk) riskStatus = "ok";
  else {
    riskStatus = "missing";
    flags.push({
      check: "risk",
      detail: "RISK_RATING was set and verdict is APPROVE but no `Risk:` line",
    });
  }

  return {
    mode: multi ? "multi" : "single",
    posted: true,
    verdict: { status: verdictStatus, label: parsed.verdict },
    roster: { status: rosterStatus, missing: missingRoster },
    risk: { status: riskStatus },
    reviewers,
    findingCount: posted.comments.length,
    flags,
    adherent: flags.length === 0,
  };
}
