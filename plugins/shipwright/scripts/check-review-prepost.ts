#!/usr/bin/env bun
// Pre-post reviewer check for /review (Step 10.6).
//
// Before the review is posted, verify that a saved, well-formed response
// exists for every configured reviewer and, when more than one reviewer is
// configured, that the body carries the `Reviewers:` roster block with one
// line per configured reviewer (references/review/multi-reviewer.md "Roster
// block"). The verifier response is saved but not required.
//
// CLI (JSON arg or stdin); prints {valid, error?}, exit 1 when invalid:
//   bun run plugins/shipwright/scripts/check-review-prepost.ts '{"reviewers":["shipwright:code-reviewer"],"workspaceRoot":"/w","pr":12,"body":"Verdict: APPROVE"}'

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type PrePostInput = {
  /** Configured entries, `type` or `type@model`; normalized to bare types. */
  reviewers: string[];
  /** Saved response text per bare reviewer type; null/missing = no saved file. */
  responses: Record<string, string | null | undefined>;
  body: string;
};

export type PrePostResult = { valid: boolean; error?: string };

/** Strip a trailing `@model` suffix (`type@opus` → `type`); files and roster lines use the bare type. */
export function bareType(entry: string): string {
  return entry.trim().replace(/@[^@]*$/, "");
}

/** Bare types in configured order, deduplicated (first occurrence wins). */
export function normalizeReviewers(entries: string[]): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (typeof e !== "string") continue;
    const t = bareType(e);
    if (t !== "" && !out.includes(t)) out.push(t);
  }
  return out;
}

function sanitize(type: string): string {
  return type.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function reviewerResponseFile(pr: number, type: string): string {
  return `pr_${pr}_reviewer_${sanitize(type)}.json`;
}

export function verifierResponseFile(pr: number): string {
  return `pr_${pr}_verifier.json`;
}

function isWellFormed(text: string): boolean {
  try {
    const parsed = JSON.parse(text);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as { findings?: unknown }).findings)
    );
  } catch {
    return false;
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function validatePrePost(input: PrePostInput): PrePostResult {
  try {
    const { responses } = input;
    const reviewers = Array.isArray(input.reviewers)
      ? normalizeReviewers(input.reviewers)
      : [];
    const body = typeof input.body === "string" ? input.body : "";
    if (reviewers.length === 0) {
      return { valid: false, error: "No configured reviewers supplied." };
    }

    const missing: string[] = [];
    const malformed: string[] = [];
    for (const type of reviewers) {
      const text = responses?.[type];
      if (typeof text !== "string" || text.trim() === "") missing.push(type);
      else if (!isWellFormed(text)) malformed.push(type);
    }
    if (missing.length > 0) {
      return {
        valid: false,
        error: `No saved response for reviewer(s): ${missing.join(", ")}. Save each reviewer's JSON response to state/reviews/ (Step 7) before posting.`,
      };
    }
    if (malformed.length > 0) {
      return {
        valid: false,
        error: `Saved response for reviewer(s) ${malformed.join(", ")} is not a JSON object with a findings array. Re-dispatch and save a well-formed response before posting.`,
      };
    }

    if (reviewers.length > 1) {
      const lines = body.split("\n");
      const start = lines.findIndex((l) => /^\s*Reviewers:\s*$/.test(l));
      if (start === -1) {
        return {
          valid: false,
          error: `Review body has no "Reviewers:" roster block, required with ${reviewers.length} reviewers. Add "Reviewers:" followed by one "- type (model, N findings|no findings)" line per reviewer.`,
        };
      }
      const rosterLines = lines.slice(start + 1);
      const absent = reviewers.filter(
        (type) =>
          !rosterLines.some((l) =>
            new RegExp(
              `^\\s*-\\s+${escapeRe(type)}\\s+\\([^,()]+,\\s*(?:\\d+ findings?|no findings)\\)\\s*$`,
            ).test(l),
          ),
      );
      if (absent.length > 0) {
        return {
          valid: false,
          error: `Roster block is missing a line for reviewer(s): ${absent.join(", ")}. Use one "- type (model, N findings|no findings)" line per configured reviewer.`,
        };
      }
    }
    return { valid: true };
  } catch (e) {
    return { valid: false, error: `Pre-post check failed: ${String(e)}` };
  }
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const arg = process.argv[2];
  const raw = arg && arg.length > 0 ? arg : await Bun.stdin.text();
  let result: PrePostResult;
  try {
    const p = JSON.parse(raw) as {
      reviewers?: string[];
      workspaceRoot?: string;
      pr?: number;
      body?: string;
    };
    if (
      !Array.isArray(p.reviewers) ||
      typeof p.workspaceRoot !== "string" ||
      typeof p.pr !== "number"
    ) {
      result = {
        valid: false,
        error:
          'Input JSON needs "reviewers" (string[]), "workspaceRoot" (string) and "pr" (number)',
      };
    } else {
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
      result = validatePrePost({
        reviewers: p.reviewers,
        responses,
        body: p.body ?? "",
      });
    }
  } catch (e) {
    result = { valid: false, error: `Invalid input JSON: ${String(e)}` };
  }
  console.log(JSON.stringify(result));
  if (!result.valid) process.exit(1);
}
