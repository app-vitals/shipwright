/**
 * task-store/src/review-pass-summary-service.ts
 * ReviewPassSummaryService — the read side of review passes for the Quality
 * tab (metrics-quality-tab 4.3): an account- and range-scoped summary grouped
 * by reviewer type. Writes nothing.
 *
 * Per reviewer type, six counts. The unit is the pass: a re-sent pass
 * replaces its rows and a review at a new commit is a new pass, so each
 * stored pass counts once.
 *   - passes      ReviewerOutcome rows (one per reviewer per pass)
 *   - returned    merged findings naming the reviewer
 *   - survived    of those, findings not dropped by verification
 *   - posted      of those, findings posted
 * returned, survived and posted are counted from the findings, over only the
 * passes where the reviewer has an outcome row, so survived <= returned for
 * every reviewer. The stored outcome counts are not summed: older rows took
 * returned from the raw response, a different unit from survived.
 *   - caughtAlone ReviewFinding rows whose `reviewers` is exactly this one
 *   - alsoRaised  ReviewFinding rows naming this reviewer and at least one
 *                 other (so a finding raised by two reviewers counts as
 *                 alsoRaised for both and caughtAlone for neither)
 * caughtAlone and alsoRaised cover every merged finding of the pass, whatever
 * its verification or posted state, the same footing as `returned`. A reviewer
 * with outcome rows but no findings reports zero for all four.
 *
 * The range filters on createdAt (when the rows were first stored): `since`
 * inclusive, `until` exclusive. Scope: `accountId` (a string, including the
 * empty no-access sentinel, restricts; null = unrestricted) and `repos` (null
 * = unrestricted; [] matches nothing). Two queries, however many passes.
 */

import { BadRequestError } from "./errors.ts";
import type { PrismaClient } from "./index.ts";

export interface ReviewPassSummaryScope {
  accountId: string | null;
  repos: string[] | null;
}

export interface ReviewPassSummaryFilter {
  repo?: string;
  /** ISO timestamp; only rows first stored at or after it. */
  since?: string;
  /** ISO timestamp; only rows first stored before it. */
  until?: string;
}

export interface ReviewerSummary {
  reviewerType: string;
  passes: number;
  returned: number;
  survived: number;
  posted: number;
  caughtAlone: number;
  alsoRaised: number;
}

export interface ReviewPassSummaryResult {
  reviewers: ReviewerSummary[];
}

export interface ReviewPassSummaryServiceLike {
  summary(
    scope: ReviewPassSummaryScope,
    filter: ReviewPassSummaryFilter,
  ): Promise<ReviewPassSummaryResult>;
}

function parseTime(name: string, raw: string): Date {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new BadRequestError(`${name} must be a valid ISO timestamp`);
  }
  return d;
}

export class ReviewPassSummaryService implements ReviewPassSummaryServiceLike {
  constructor(private prisma: PrismaClient) {}

  /** Where clause shared by both tables; null = matches nothing. */
  private where(
    scope: ReviewPassSummaryScope,
    f: ReviewPassSummaryFilter,
  ): Record<string, unknown> | null {
    if (scope.repos !== null) {
      if (scope.repos.length === 0) return null;
      if (f.repo && !scope.repos.includes(f.repo)) return null;
    }
    const created: Record<string, Date> = {};
    if (f.since) created.gte = parseTime("since", f.since);
    if (f.until) created.lt = parseTime("until", f.until);
    return {
      ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
      ...(f.repo ? { repo: f.repo } : {}),
      ...(Object.keys(created).length > 0 ? { createdAt: created } : {}),
    };
  }

  async summary(
    scope: ReviewPassSummaryScope,
    filter: ReviewPassSummaryFilter,
  ): Promise<ReviewPassSummaryResult> {
    const where = this.where(scope, filter);
    if (where === null) return { reviewers: [] };

    const [outcomes, findings] = await this.prisma.$transaction([
      this.prisma.reviewerOutcome.findMany({
        where,
        select: { prRecordId: true, passKey: true, reviewerType: true },
      }),
      this.prisma.reviewFinding.findMany({
        where,
        select: {
          prRecordId: true,
          passKey: true,
          reviewers: true,
          verification: true,
          posted: true,
        },
      }),
    ]);

    const byType = new Map<string, ReviewerSummary>();
    const entry = (reviewerType: string): ReviewerSummary => {
      let e = byType.get(reviewerType);
      if (!e) {
        e = {
          reviewerType,
          passes: 0,
          returned: 0,
          survived: 0,
          posted: 0,
          caughtAlone: 0,
          alsoRaised: 0,
        };
        byType.set(reviewerType, e);
      }
      return e;
    };
    // The passes each reviewer has an outcome row in: only those passes feed
    // any of its counts, so a pass recorded without that reviewer's outcome
    // contributes to neither returned nor survived.
    const ranIn = new Set<string>();
    const passKeyOf = (prRecordId: string, passKey: string, type: string) =>
      JSON.stringify([prRecordId, passKey, type]);
    for (const o of outcomes) {
      entry(o.reviewerType).passes += 1;
      ranIn.add(passKeyOf(o.prRecordId, o.passKey, o.reviewerType));
    }
    for (const f of findings) {
      const distinct = [...new Set(f.reviewers)];
      for (const r of distinct) {
        if (!ranIn.has(passKeyOf(f.prRecordId, f.passKey, r))) continue;
        const e = entry(r);
        e.returned += 1;
        if (f.verification !== "dropped") e.survived += 1;
        if (f.posted) e.posted += 1;
        if (distinct.length === 1) e.caughtAlone += 1;
        else e.alsoRaised += 1;
      }
    }
    return {
      reviewers: [...byType.values()].sort((a, b) =>
        a.reviewerType.localeCompare(b.reviewerType),
      ),
    };
  }
}
