/**
 * metrics/src/lib/reviewer-ratios.ts
 * Pure ratio helpers for the Quality tab's reviewers route: findings per pass
 * and the share of a reviewer's findings that were upheld (survived
 * verification). No I/O.
 */

import type { ReviewerSummaryRecord } from "./task-store-client.ts";

export interface ShareUpheld {
  survived: number;
  returned: number;
  /** survived / returned; null when the reviewer returned nothing. */
  ratio: number | null;
}

/** Findings returned per pass; null when the reviewer took part in no pass. */
export function findingsPerPass(
  returned: number,
  passes: number,
): number | null {
  return passes > 0 ? returned / passes : null;
}

/** Share of returned findings that survived; ratio is null when none returned. */
export function shareUpheld(survived: number, returned: number): ShareUpheld {
  return {
    survived,
    returned,
    ratio: returned > 0 ? survived / returned : null,
  };
}

/** One row of the reviewers route. */
export interface ReviewerRow extends ReviewerSummaryRecord {
  findingsPerPass: number | null;
  shareUpheld: ShareUpheld;
  /**
   * "Ran when configured" is not available: the adherence summary does not
   * carry it, so it is always null (`available: false`).
   */
  ranWhenConfigured: { available: false; value: null };
}

/** The reviewers-route row for one reviewer type's summed counts. */
export function toReviewerRow(r: ReviewerSummaryRecord): ReviewerRow {
  return {
    reviewerType: r.reviewerType,
    passes: r.passes,
    returned: r.returned,
    survived: r.survived,
    posted: r.posted,
    caughtAlone: r.caughtAlone,
    alsoRaised: r.alsoRaised,
    findingsPerPass: findingsPerPass(r.returned, r.passes),
    shareUpheld: shareUpheld(r.survived, r.returned),
    ranWhenConfigured: { available: false, value: null },
  };
}
