#!/usr/bin/env bun
// Pre-post reviewer check for /review (Step 10.6).
//
// Before the review is posted, verify that when more than one reviewer is
// configured the body carries the `Reviewers:` roster block with one line per
// configured reviewer (references/review/multi-reviewer.md "Roster block").
// Input keys other than `reviewers` and `body` are ignored.
//
// CLI (JSON arg or stdin); prints {valid, error?}, exit 1 when invalid:
//   bun run plugins/shipwright/scripts/check-review-prepost.ts '{"reviewers":["shipwright:code-reviewer"],"body":"Verdict: APPROVE"}'

export type PrePostInput = {
  /** Configured entries, `type` or `type@model`; normalized to bare types. */
  reviewers: string[];
  body: string;
};

export type PrePostResult = { valid: boolean; error?: string };

/** Strip a trailing `@model` suffix (`type@opus` → `type`); roster lines use the bare type. */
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

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function validatePrePost(input: PrePostInput): PrePostResult {
  try {
    const reviewers = Array.isArray(input.reviewers)
      ? normalizeReviewers(input.reviewers)
      : [];
    const body = typeof input.body === "string" ? input.body : "";
    if (reviewers.length === 0) {
      return { valid: false, error: "No configured reviewers supplied." };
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
            // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the reviewer type is passed through escapeRe inside a fixed roster-line pattern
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
    const p = JSON.parse(raw) as { reviewers?: string[]; body?: string };
    if (!Array.isArray(p.reviewers)) {
      result = {
        valid: false,
        error: 'Input JSON needs "reviewers" (string[])',
      };
    } else {
      result = validatePrePost({ reviewers: p.reviewers, body: p.body ?? "" });
    }
  } catch (e) {
    result = { valid: false, error: `Invalid input JSON: ${String(e)}` };
  }
  console.log(JSON.stringify(result));
  if (!result.valid) process.exit(1);
}
