/**
 * task-store/src/advisory-sibling-finding-read-service.ts
 * AdvisorySiblingFindingReadService: a paged, account-scoped list of advisory
 * ReviewFinding rows (findings that relied on a sibling repo) across PRs, with
 * the sibling-usage fields of the pass each came from. Read-only; the rows are
 * written by ReviewPassService.
 *
 * Paging is keyset on (createdAt, id), oldest first. Scope: `accountId` (a
 * string, including the empty no-access sentinel, restricts; null =
 * unrestricted) and `repos` (null = every repo; an array restricts, [] matches
 * nothing). The pass fields live on the ReviewerOutcome rows of the same
 * (prRecordId, passKey) and are joined in a second query for the page.
 *
 * `originalText` is never selected or returned: it can hold private code and
 * is read only by GET /prs/:id/review-passes.
 */

import type { Principal } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import type { PrismaClient, ReviewFinding } from "./index.ts";
import { cursorWhere, decodeCursor, encodeCursor } from "./lib/cursor.ts";
import {
  REVIEW_FINDING_VERIFICATIONS,
  type ReviewFindingVerificationValue,
} from "./review-pass.ts";

export const DEFAULT_ADVISORY_SIBLING_LIMIT = 100;
export const MAX_ADVISORY_SIBLING_LIMIT = 500;

/** Caller identity; the service applies its account and repo scope. */
export type AdvisorySiblingScope = Principal;

export interface AdvisorySiblingFilter {
  repo?: string;
  /** ISO timestamp; only findings created at or after it. */
  since?: string;
  /** ISO timestamp; only findings created before it (exclusive). */
  until?: string;
  /** Only findings whose `siblingsRelied` contains this repo. */
  siblingRepo?: string;
  verification?: ReviewFindingVerificationValue;
  limit?: number;
  cursor?: string;
}

/** Pass-level sibling usage, from the ReviewerOutcome rows of the finding's pass. */
export interface AdvisorySiblingPassFields {
  siblingMode: string | null;
  siblingsOffered: string[];
  privateScanStatus: string | null;
  privateScanReason: string | null;
  privateScanMs: number | null;
}

export type AdvisorySiblingFinding = Omit<ReviewFinding, "originalText"> &
  AdvisorySiblingPassFields;

export interface AdvisorySiblingListResult {
  findings: AdvisorySiblingFinding[];
  total: number;
  nextCursor: string | null;
}

export interface AdvisorySiblingFindingReadServiceLike {
  list(
    scope: AdvisorySiblingScope,
    filter: AdvisorySiblingFilter,
  ): Promise<AdvisorySiblingListResult>;
}

export function clampAdvisorySiblingLimit(limit: number | undefined): number {
  return Math.min(
    Math.max(limit ?? DEFAULT_ADVISORY_SIBLING_LIMIT, 1),
    MAX_ADVISORY_SIBLING_LIMIT,
  );
}

/** Parse and validate the raw query; throws BadRequestError (400) on bad input. */
export function parseAdvisorySiblingQuery(
  q: Record<string, string | undefined>,
): AdvisorySiblingFilter {
  let limit: number | undefined;
  if (q.limit !== undefined) {
    limit = Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new BadRequestError("limit must be a positive integer");
    }
  }
  if (q.since && Number.isNaN(new Date(q.since).getTime())) {
    throw new BadRequestError("since must be a valid ISO timestamp");
  }
  if (q.until && Number.isNaN(new Date(q.until).getTime())) {
    throw new BadRequestError("until must be a valid ISO timestamp");
  }
  if (
    q.verification &&
    !(REVIEW_FINDING_VERIFICATIONS as readonly string[]).includes(
      q.verification,
    )
  ) {
    throw new BadRequestError(
      `verification must be one of ${REVIEW_FINDING_VERIFICATIONS.join(", ")}`,
    );
  }
  return {
    repo: q.repo || undefined,
    since: q.since || undefined,
    until: q.until || undefined,
    siblingRepo: q.siblingRepo || undefined,
    verification: (q.verification || undefined) as
      | ReviewFindingVerificationValue
      | undefined,
    limit,
    cursor: q.cursor,
  };
}

const EMPTY: AdvisorySiblingListResult = {
  findings: [],
  total: 0,
  nextCursor: null,
};

const NO_PASS: AdvisorySiblingPassFields = {
  siblingMode: null,
  siblingsOffered: [],
  privateScanStatus: null,
  privateScanReason: null,
  privateScanMs: null,
};

export class AdvisorySiblingFindingReadService
  implements AdvisorySiblingFindingReadServiceLike
{
  constructor(private readonly prisma: PrismaClient) {}

  async list(
    scope: AdvisorySiblingScope,
    filter: AdvisorySiblingFilter,
  ): Promise<AdvisorySiblingListResult> {
    const cursor =
      filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
    const since = filter.since ? new Date(filter.since) : undefined;
    if (since && Number.isNaN(since.getTime())) {
      throw new BadRequestError("since must be a valid ISO timestamp");
    }
    const until = filter.until ? new Date(filter.until) : undefined;
    if (until && Number.isNaN(until.getTime())) {
      throw new BadRequestError("until must be a valid ISO timestamp");
    }
    if (scope.repos !== null) {
      if (scope.repos.length === 0) return EMPTY;
      if (filter.repo && !scope.repos.includes(filter.repo)) return EMPTY;
    }
    const where = {
      advisory: true,
      ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
      ...(filter.repo ? { repo: filter.repo } : {}),
      ...(since || until
        ? {
            createdAt: {
              ...(since ? { gte: since } : {}),
              ...(until ? { lt: until } : {}),
            },
          }
        : {}),
      ...(filter.siblingRepo
        ? { siblingsRelied: { has: filter.siblingRepo } }
        : {}),
      ...(filter.verification ? { verification: filter.verification } : {}),
    };
    const limit = clampAdvisorySiblingLimit(filter.limit);
    const pageWhere = cursor
      ? { AND: [where, cursorWhere(cursor, "asc")] }
      : where;
    const [fetched, total] = await this.prisma.$transaction([
      this.prisma.reviewFinding.findMany({
        where: pageWhere,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        omit: { originalText: true },
        take: limit + 1,
      }),
      this.prisma.reviewFinding.count({ where }),
    ]);
    const hasMore = fetched.length > limit;
    const page = hasMore ? fetched.slice(0, limit) : fetched;
    const passes = await this.loadPasses(page);
    const findings: AdvisorySiblingFinding[] = page.map((row) => {
      // `omit` keeps the column out of the query; the destructure keeps it out
      // of the response whatever the query returned.
      const { originalText: _omitted, ...rest } = row as typeof row & {
        originalText?: unknown;
      };
      return {
        ...rest,
        ...(passes.get(passId(row.prRecordId, row.passKey)) ?? NO_PASS),
      };
    });
    const last = findings[findings.length - 1];
    return {
      findings,
      total,
      nextCursor:
        hasMore && last
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
          : null,
    };
  }

  /** Pass fields for each (prRecordId, passKey) on the page; repeated on each outcome row, so any one will do. */
  private async loadPasses(
    page: { prRecordId: string; passKey: string }[],
  ): Promise<Map<string, AdvisorySiblingPassFields>> {
    const out = new Map<string, AdvisorySiblingPassFields>();
    if (page.length === 0) return out;
    const seen = new Set<string>();
    const pairs: { prRecordId: string; passKey: string }[] = [];
    for (const f of page) {
      const key = passId(f.prRecordId, f.passKey);
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ prRecordId: f.prRecordId, passKey: f.passKey });
    }
    const rows = await this.prisma.reviewerOutcome.findMany({
      where: { OR: pairs },
      orderBy: [{ reviewerType: "asc" }],
      select: {
        prRecordId: true,
        passKey: true,
        siblingMode: true,
        siblingsOffered: true,
        privateScanStatus: true,
        privateScanReason: true,
        privateScanMs: true,
      },
    });
    for (const r of rows) {
      const key = passId(r.prRecordId, r.passKey);
      if (out.has(key)) continue;
      out.set(key, {
        siblingMode: r.siblingMode,
        siblingsOffered: r.siblingsOffered,
        privateScanStatus: r.privateScanStatus,
        privateScanReason: r.privateScanReason,
        privateScanMs: r.privateScanMs,
      });
    }
    return out;
  }
}

function passId(prRecordId: string, passKey: string): string {
  return `${prRecordId}\u0000${passKey}`;
}
