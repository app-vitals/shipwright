/**
 * task-store/src/review-finding-outcome.ts
 * Derives a review finding's outcome on read. Never stored: it comes from the
 * posted flag, the thread id, the PR state and the patch ledger entries
 * (PrFinding, ref `thread:{threadId}@{commentCount}`) for the finding's thread.
 */

export const REVIEW_FINDING_OUTCOMES = [
  "fixed",
  "rejected",
  "open at merge",
  "not posted",
  "unknown",
] as const;

export type ReviewFindingOutcome = (typeof REVIEW_FINDING_OUTCOMES)[number];

export interface OutcomeLedgerEntry {
  disposition: "resolved" | "superseded" | "rejected";
  /** Ordering key: ISO timestamp the entry was recorded at. On a tie the later entry in the list decides. */
  at: string;
}

export interface OutcomeInput {
  posted: boolean;
  threadId: string | null;
  prState: "open" | "merged" | "closed" | null | undefined;
  /** Patch-source ledger entries already matched to this finding's thread. */
  entries: OutcomeLedgerEntry[];
}

function time(at: string): number {
  const t = Date.parse(at);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

export function deriveFindingOutcome(
  input: OutcomeInput,
): ReviewFindingOutcome {
  if (!input.posted) return "not posted";
  if (!input.threadId) return "unknown";
  let latest: OutcomeLedgerEntry | undefined;
  for (const e of input.entries) {
    if (e.disposition !== "resolved" && e.disposition !== "rejected") continue;
    if (!latest || time(e.at) >= time(latest.at)) latest = e;
  }
  if (latest) return latest.disposition === "resolved" ? "fixed" : "rejected";
  return input.prState === "merged" ? "open at merge" : "unknown";
}
