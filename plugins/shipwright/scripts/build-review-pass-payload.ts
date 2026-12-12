#!/usr/bin/env bun
// Review-pass payload builder for /review (Step 11a, quality-recording-2.2).
//
// Builds the body for `POST /prs/:id/review-passes` from the review run's
// data: the configured reviewers (with the model the command resolved for
// each dispatch), each reviewer's saved raw response, the merged findings
// with their `sources` side map and verifier verdicts, and the review comments
// GitHub reported after posting. Pure counting and mapping only — it never
// re-scores a finding.
//
// CLI (JSON arg or stdin; prints the payload, exit 1 on invalid input):
//   bun run plugins/shipwright/scripts/build-review-pass-payload.ts '{"workspaceRoot":"/w","pr":12,"commitSha":"abc","verdict":"COMMENT","reviewers":["shipwright:code-reviewer"],"fallbackModel":"sonnet","verifierRan":false,"findings":[],"postedComments":[]}'

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeReviewers, reviewerResponseFile } from "./check-review-prepost";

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
};

export type PostedComment = {
  id: number | string;
  path?: string | null;
  line?: number | null;
};

export type PassPayloadInput = {
  commitSha?: string;
  reviewCycle?: number;
  verdict: "APPROVE" | "COMMENT" | "REQUEST_CHANGES";
  /** Configured entries, `type` or `type@model`, in configured order. */
  reviewers: string[];
  /** Model resolved by the command for entries without an `@model`. */
  fallbackModel?: string | null;
  /** Saved raw response text per bare reviewer type; null/missing = none. */
  responses: Record<string, string | null | undefined>;
  /** True only when `shipwright:finding-verifier` ran and returned verdicts. */
  verifierRan: boolean;
  /** Every merged finding, including ones the verifier dropped. */
  findings: PassFinding[];
  /** Review comments GitHub reported for the posted review. */
  postedComments: PostedComment[];
};

type Outcome = {
  reviewerType: string;
  model: string | null;
  returnedCount: number;
  survivedCount: number;
  postedCount: number;
};

type FindingRow = {
  reviewers: string[];
  verification: "verified" | "dropped" | "unverified";
  posted: boolean;
  file: string | null;
  line: number | null;
  title: string;
  commentId: string | null;
};

export type PassPayload = {
  commitSha?: string;
  reviewCycle?: number;
  verdict: PassPayloadInput["verdict"];
  totalFindings: number;
  outcomes: Outcome[];
  findings: FindingRow[];
};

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

function returnedCount(text: string | null | undefined): number {
  if (typeof text !== "string") return 0;
  try {
    const parsed = JSON.parse(text) as { findings?: unknown };
    return Array.isArray(parsed?.findings) ? parsed.findings.length : 0;
  } catch {
    return 0;
  }
}

export function buildReviewPassPayload(input: PassPayloadInput): PassPayload {
  const types = normalizeReviewers(input.reviewers);
  const models = entryModels(input.reviewers);
  const unusedComments = [...(input.postedComments ?? [])];

  const findings: FindingRow[] = input.findings.map((f) => {
    const verification: FindingRow["verification"] = !input.verifierRan
      ? "unverified"
      : f.substantiated === false
        ? "dropped"
        : "verified";
    const posted = f.posted && verification !== "dropped";
    let commentId: string | null = null;
    if (posted && f.file != null && f.line != null) {
      const at = unusedComments.findIndex(
        (c) => c.path === f.file && c.line === f.line,
      );
      if (at !== -1) {
        commentId = String(unusedComments[at]?.id);
        unusedComments.splice(at, 1);
      }
    }
    return {
      reviewers: [...f.sources],
      verification,
      posted,
      file: f.file ?? null,
      line: f.line ?? null,
      title: f.title,
      commentId,
    };
  });

  const outcomes: Outcome[] = types.map((type) => {
    const mine = findings.filter((f) => f.reviewers.includes(type));
    return {
      reviewerType: type,
      model: models.get(type) ?? input.fallbackModel ?? null,
      returnedCount: returnedCount(input.responses?.[type]),
      survivedCount: mine.filter((f) => f.verification !== "dropped").length,
      postedCount: mine.filter((f) => f.posted).length,
    };
  });

  const payload: PassPayload = {
    verdict: input.verdict,
    totalFindings: findings.filter((f) => f.verification !== "dropped").length,
    outcomes,
    findings,
  };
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
    const p = JSON.parse(raw) as Omit<PassPayloadInput, "responses"> & {
      workspaceRoot?: string;
      pr?: number;
    };
    if (
      !Array.isArray(p.reviewers) ||
      !Array.isArray(p.findings) ||
      typeof p.workspaceRoot !== "string" ||
      typeof p.pr !== "number"
    ) {
      throw new Error(
        'Input JSON needs "reviewers", "findings" (arrays), "workspaceRoot" (string) and "pr" (number)',
      );
    }
    const dir = join(p.workspaceRoot, "state", "reviews");
    const responses: Record<string, string | null> = {};
    for (const type of normalizeReviewers(p.reviewers)) {
      try {
        responses[type] = readFileSync(
          join(dir, reviewerResponseFile(p.pr, type)),
          "utf-8",
        );
      } catch {
        responses[type] = null;
      }
    }
    console.log(
      JSON.stringify(
        buildReviewPassPayload({
          ...p,
          verifierRan: p.verifierRan === true,
          postedComments: p.postedComments ?? [],
          responses,
        }),
      ),
    );
  } catch (e) {
    console.error(`Invalid input: ${String(e)}`);
    process.exit(1);
  }
}
