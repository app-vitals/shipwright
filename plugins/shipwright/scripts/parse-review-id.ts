#!/usr/bin/env bun
// Review-id parser for /review (Step 11 item 9, quality-recording-6.2).
//
// Pulls the numeric GitHub review id out of a posted review's `html_url`, which
// ends in a fragment like `#pullrequestreview-1234567890`. Pure parsing only.
//
// CLI (URL as the first argument; prints the id, or nothing when there is no
// match; always exits 0):
//   bun run plugins/shipwright/scripts/parse-review-id.ts "https://github.com/o/r/pull/12#pullrequestreview-1234567890"

const REVIEW_FRAGMENT = /#pullrequestreview-(\d+)$/;

export function parseReviewId(url: string | null | undefined): string | null {
  if (typeof url !== "string") return null;
  const match = REVIEW_FRAGMENT.exec(url.trim());
  return match ? match[1] : null;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const id = parseReviewId(process.argv[2]);
  if (id !== null) console.log(id);
}
