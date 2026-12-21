#!/usr/bin/env bun
// Review-pass payload builder for /review (Step 11a, quality-recording-2.2).
//
// Builds the body for `POST /prs/:id/review-passes` from the review run's
// data: the configured reviewers (with the model the command resolved for
// each dispatch), the merged findings
// with their `sources` side map and verifier verdicts, and the review comments
// GitHub reported after posting. Pure counting and mapping only — it never
// re-scores a finding.
//
// CLI (JSON arg or stdin; prints the payload, exit 1 on invalid input):
//   bun run plugins/shipwright/scripts/build-review-pass-payload.ts '{"commitSha":"abc","verdict":"COMMENT","reviewers":["shipwright:code-reviewer"],"fallbackModel":"sonnet","verifierRan":false,"findings":[],"postedComments":[]}'

import { normalizeReviewers } from "./check-review-prepost";

export type PassFinding = {
  title: string;
  file?: string | null;
  line?: number | null;
  /** Subagent types that reported a member of the merged group. */
  sources: string[];
  /** Kept after the confidence floor and cap, so it went into the review. */
  posted: boolean;
  /** The verifier's verdict; null or absent when it gave none. */
  substantiated?: boolean | null;
  /**
   * The finding's text before it was rewritten for privacy. May hold private
   * code: it goes to the review pass record only, never into posted text.
   */
  originalText?: string | null;
  /** Sibling repos (`org/repo`) the finding relied on; omitted when none. */
  siblingsRelied?: string[];
  /** Held as advisory (sibling-based finding outside `enforce`): never posted. */
  advisory?: boolean;
  /** Merged severity: the group's highest. Omitted from the row when absent or unknown. */
  severity?: "critical" | "important" | "suggestion" | null;
  /** Category of the member whose severity was kept. */
  category?: string | null;
  /** Merged confidence 0-100: the group's highest. */
  confidence?: number | null;
  /** The verifier's judgment of whether the linked task's text named the finding. */
  criteriaCoverage?: "named" | "not_named" | "no_task" | null;
};

const SEVERITIES = ["critical", "important", "suggestion"];
const CRITERIA_COVERAGE = ["named", "not_named", "no_task"];
const MAX_CATEGORY_LENGTH = 100;

/** One entry of `check-review-disclosure.ts`'s `rewritten[]`. */
export type RewrittenItem = {
  kind: "body" | "comment";
  path?: string | null;
  line?: number | null;
  original: string;
};

export type PostedComment = {
  id: number | string;
  path?: string | null;
  line?: number | null;
  /** GraphQL node id of the review thread holding this comment; absent when the read failed. */
  threadId?: string | null;
};

export type PassPayloadInput = {
  commitSha?: string;
  reviewCycle?: number;
  verdict: "APPROVE" | "COMMENT" | "REQUEST_CHANGES";
  /** Configured entries, `type` or `type@model`, in configured order. */
  reviewers: string[];
  /** Model resolved by the command for entries without an `@model`. */
  fallbackModel?: string | null;
  /**
   * Saved raw response text per bare reviewer type. Not used for counts: a
   * raw response is pre-merge and can be missing or malformed, so counting it
   * could put survived above returned.
   */
  responses?: Record<string, string | null | undefined>;
  /** True only when `shipwright:finding-verifier` ran and returned verdicts. */
  verifierRan: boolean;
  /** Every merged finding, including ones the verifier dropped. */
  findings: PassFinding[];
  /** Review comments GitHub reported for the posted review. */
  postedComments: PostedComment[];
  /** `rewritten[]` from the private-detail check (Step 10.4); optional. */
  rewritten?: RewrittenItem[];
  /**
   * True for a staged review (`auto_post_reviews` false): nothing reached
   * GitHub, so every finding is recorded `posted: false` with no comment id.
   */
  staged?: boolean;
  /**
   * False when the PR has no linked task: every finding without a verifier
   * judgment records `no_task`, whether or not the verifier ran.
   */
  linkedTask?: boolean;
  /** Sibling repos each reviewer opened, keyed by bare reviewer type; optional. */
  siblingsOpened?: Record<string, string[] | null | undefined>;
  /** Sibling mode for the pass (`off`, `available`, `enforce`); omit when unknown. */
  siblingMode?: string | null;
  /** Result of the private-detail scan (Step 10.4): `status`, `reason`, `durationMs`; omit when it did not run. */
  scan?: {
    status?: string | null;
    reason?: string | null;
    durationMs?: number | null;
  } | null;
};

type Outcome = {
  reviewerType: string;
  model: string | null;
  returnedCount: number;
  survivedCount: number;
  postedCount: number;
  /** Present only when the reviewer opened at least one sibling. */
  siblingsOpened?: string[];
};

type FindingRow = {
  reviewers: string[];
  verification: "verified" | "dropped" | "unverified";
  posted: boolean;
  file: string | null;
  line: number | null;
  title: string;
  commentId: string | null;
  /** Present only for a posted inline finding whose thread id was read. */
  threadId?: string;
  /** Present only when the finding was rewritten for privacy. */
  originalText?: string;
  /** Present only when the finding relied on at least one sibling. */
  siblingsRelied?: string[];
  /** Present (true) only for a held sibling-based finding. */
  advisory?: true;
  /** Present only when the merged finding carried a valid value. */
  severity?: "critical" | "important" | "suggestion";
  category?: string;
  confidence?: number;
  criteriaCoverage?: "named" | "not_named" | "no_task";
};

export type PassPayload = {
  commitSha?: string;
  reviewCycle?: number;
  verdict: PassPayloadInput["verdict"];
  totalFindings: number;
  siblingMode?: string;
  privateScanStatus?: string;
  privateScanReason?: string;
  privateScanDurationMs?: number;
  outcomes: Outcome[];
  findings: FindingRow[];
};

/** Dedupe keeping first-seen order; drops non-strings and blanks. */
function uniqueRepos(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const r of list) {
    if (typeof r === "string" && r.trim() !== "" && !out.includes(r))
      out.push(r);
  }
  return out;
}

function entryModels(entries: string[]): Map<string, string | null> {
  const models = new Map<string, string | null>();
  for (const e of entries) {
    if (typeof e !== "string") continue;
    const at = e.trim().lastIndexOf("@");
    const type = at === -1 ? e.trim() : e.trim().slice(0, at);
    const model = at === -1 ? "" : e.trim().slice(at + 1);
    if (type !== "" && !models.has(type)) models.set(type, model || null);
  }
  return models;
}

/**
 * Pair each rewritten original with a finding: comments by file and line,
 * body rewrites with a finding that has no file and line (folded into the
 * body). An original that pairs with nothing goes to the first finding that
 * has none yet, so it is never lost.
 */
function assignOriginals(
  findings: PassFinding[],
  rewritten: RewrittenItem[],
): (string | null)[] {
  const out: (string | null)[] = findings.map((f) => f.originalText ?? null);
  const join = (i: number, text: string) => {
    out[i] = out[i] == null ? text : `${out[i]}\n\n${text}`;
  };
  const rest: string[] = [];
  for (const r of rewritten) {
    if (typeof r?.original !== "string" || r.original === "") continue;
    let at = -1;
    if (r.kind === "comment" && r.path != null && r.line != null) {
      at = findings.findIndex((f) => f.file === r.path && f.line === r.line);
    } else if (r.kind === "body") {
      at = findings.findIndex(
        (f, i) => f.file == null && f.line == null && out[i] == null,
      );
    }
    if (at === -1) rest.push(r.original);
    else join(at, r.original);
  }
  for (const text of rest) {
    const at = out.findIndex((o) => o == null);
    if (at !== -1) join(at, text);
    else if (out.length > 0) join(0, text);
  }
  return out;
}

export function buildReviewPassPayload(input: PassPayloadInput): PassPayload {
  const types = normalizeReviewers(input.reviewers);
  const models = entryModels(input.reviewers);
  const unusedComments = [...(input.postedComments ?? [])];

  const originals = assignOriginals(input.findings, input.rewritten ?? []);
  const findings: FindingRow[] = input.findings.map((f, idx) => {
    const verification: FindingRow["verification"] = !input.verifierRan
      ? "unverified"
      : f.substantiated === false
        ? "dropped"
        : "verified";
    const advisory = f.advisory === true;
    const posted =
      input.staged !== true &&
      !advisory &&
      f.posted &&
      verification !== "dropped";
    let commentId: string | null = null;
    let threadId: string | undefined;
    if (posted && f.file != null && f.line != null) {
      const at = unusedComments.findIndex(
        (c) => c.path === f.file && c.line === f.line,
      );
      if (at !== -1) {
        commentId = String(unusedComments[at]?.id);
        const t = unusedComments[at]?.threadId;
        if (typeof t === "string" && t.trim() !== "") threadId = t.trim();
        unusedComments.splice(at, 1);
      }
    }
    const originalText = originals[idx];
    const relied = uniqueRepos(f.siblingsRelied);
    const severity =
      typeof f.severity === "string" && SEVERITIES.includes(f.severity)
        ? f.severity
        : undefined;
    const category =
      typeof f.category === "string" && f.category.trim() !== ""
        ? f.category.trim().slice(0, MAX_CATEGORY_LENGTH)
        : undefined;
    const confidence =
      typeof f.confidence === "number" &&
      Number.isFinite(f.confidence) &&
      f.confidence >= 0 &&
      f.confidence <= 100
        ? Math.round(f.confidence)
        : undefined;
    const judged =
      typeof f.criteriaCoverage === "string" &&
      CRITERIA_COVERAGE.includes(f.criteriaCoverage)
        ? f.criteriaCoverage
        : undefined;
    const criteriaCoverage =
      judged ?? (input.linkedTask === false ? ("no_task" as const) : undefined);
    return {
      reviewers: [...f.sources],
      verification,
      posted,
      file: f.file ?? null,
      line: f.line ?? null,
      title: f.title,
      commentId,
      ...(threadId !== undefined ? { threadId } : {}),
      ...(originalText != null ? { originalText } : {}),
      ...(relied.length > 0 ? { siblingsRelied: relied } : {}),
      ...(advisory ? { advisory: true as const } : {}),
      ...(severity !== undefined ? { severity } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(criteriaCoverage !== undefined ? { criteriaCoverage } : {}),
    };
  });

  const outcomes: Outcome[] = types.map((type) => {
    const mine = findings.filter((f) => f.reviewers.includes(type));
    const opened = uniqueRepos(input.siblingsOpened?.[type]);
    return {
      reviewerType: type,
      model: models.get(type) ?? input.fallbackModel ?? null,
      // Same unit and same set as survived: merged findings this reviewer raised.
      returnedCount: mine.length,
      survivedCount: mine.filter((f) => f.verification !== "dropped").length,
      postedCount: mine.filter((f) => f.posted).length,
      ...(opened.length > 0 ? { siblingsOpened: opened } : {}),
    };
  });

  const payload: PassPayload = {
    verdict: input.verdict,
    totalFindings: findings.filter((f) => f.verification !== "dropped").length,
    outcomes,
    findings,
  };
  if (typeof input.siblingMode === "string" && input.siblingMode.trim() !== "")
    payload.siblingMode = input.siblingMode.trim();
  const scan = input.scan;
  if (typeof scan?.status === "string" && scan.status !== "")
    payload.privateScanStatus = scan.status;
  if (typeof scan?.reason === "string" && scan.reason !== "")
    payload.privateScanReason = scan.reason;
  if (
    typeof scan?.durationMs === "number" &&
    Number.isFinite(scan.durationMs) &&
    scan.durationMs >= 0
  )
    payload.privateScanDurationMs = Math.round(scan.durationMs);
  if (input.commitSha) payload.commitSha = input.commitSha;
  else if (input.reviewCycle !== undefined)
    payload.reviewCycle = input.reviewCycle;
  return payload;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const arg = process.argv[2];
  const raw = arg && arg.length > 0 ? arg : await Bun.stdin.text();
  try {
    const p = JSON.parse(raw) as PassPayloadInput;
    if (!Array.isArray(p.reviewers) || !Array.isArray(p.findings)) {
      throw new Error('Input JSON needs "reviewers" and "findings" arrays');
    }
    console.log(
      JSON.stringify(
        buildReviewPassPayload({
          ...p,
          verifierRan: p.verifierRan === true,
          postedComments: p.postedComments ?? [],
        }),
      ),
    );
  } catch (e) {
    console.error(`Invalid input: ${String(e)}`);
    process.exit(1);
  }
}
