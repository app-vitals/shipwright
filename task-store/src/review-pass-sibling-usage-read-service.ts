/**
 * task-store/src/review-pass-sibling-usage-read-service.ts
 * ReviewPassSiblingUsageReadService: a paged, account-scoped list of the
 * sibling-usage fields of ReviewerOutcome rows (one row per reviewer per
 * pass) across PRs, for the metrics service's sibling usefulness figures.
 * Read-only; the rows are written by ReviewPassService.
 *
 * Only pass-level numbers and repo names are selected: no finding or reviewer
 * text. Paging is keyset on (createdAt, id), oldest first. The range is
 * `since` (inclusive) to `until` (exclusive) on createdAt. Scope: `accountId`
 * (a string, including the empty no-access sentinel, restricts; null =
 * unrestricted) and `repos` (null = every repo; [] matches nothing).
 */

import type { Principal } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import type { PrismaClient } from "./index.ts";
import { cursorWhere, decodeCursor, encodeCursor } from "./lib/cursor.ts";

export const DEFAULT_SIBLING_USAGE_LIMIT = 500;
export const MAX_SIBLING_USAGE_LIMIT = 1000;

/** Caller identity; the service applies its account and repo scope. */
export type SiblingUsageScope = Principal;

export interface SiblingUsageFilter {
  repo?: string;
  /** ISO timestamp; only rows first stored at or after it. */
  since?: string;
  /** ISO timestamp; only rows first stored before it. */
  until?: string;
  limit?: number;
  cursor?: string;
}

export interface SiblingUsageRow {
  id: string;
  prRecordId: string;
  passKey: string;
  repo: string;
  reviewerType: string;
  siblingMode: string | null;
  siblingsOffered: string[];
  siblingsOpened: string[];
  privateScanStatus: string | null;
  privateScanReason: string | null;
  privateScanMs: number | null;
  createdAt: Date;
}

export interface SiblingUsageListResult {
  rows: SiblingUsageRow[];
  nextCursor: string | null;
}

export interface ReviewPassSiblingUsageReadServiceLike {
  list(
    scope: SiblingUsageScope,
    filter: SiblingUsageFilter,
  ): Promise<SiblingUsageListResult>;
}

export function clampSiblingUsageLimit(limit: number | undefined): number {
  return Math.min(
    Math.max(limit ?? DEFAULT_SIBLING_USAGE_LIMIT, 1),
    MAX_SIBLING_USAGE_LIMIT,
  );
}

/** Parse and validate the raw query; throws BadRequestError (400) on bad input. */
export function parseSiblingUsageQuery(
  q: Record<string, string | undefined>,
): SiblingUsageFilter {
  let limit: number | undefined;
  if (q.limit !== undefined) {
    limit = Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new BadRequestError("limit must be a positive integer");
    }
  }
  for (const key of ["since", "until"] as const) {
    const v = q[key];
    if (v && Number.isNaN(new Date(v).getTime())) {
      throw new BadRequestError(`${key} must be a valid ISO timestamp`);
    }
  }
  return {
    repo: q.repo || undefined,
    since: q.since || undefined,
    until: q.until || undefined,
    limit,
    cursor: q.cursor,
  };
}

const EMPTY: SiblingUsageListResult = { rows: [], nextCursor: null };

export class ReviewPassSiblingUsageReadService
  implements ReviewPassSiblingUsageReadServiceLike
{
  constructor(private readonly prisma: PrismaClient) {}

  async list(
    scope: SiblingUsageScope,
    filter: SiblingUsageFilter,
  ): Promise<SiblingUsageListResult> {
    const cursor =
      filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
    if (scope.repos !== null) {
      if (scope.repos.length === 0) return EMPTY;
      if (filter.repo && !scope.repos.includes(filter.repo)) return EMPTY;
    }
    const range = {
      ...(filter.since ? { gte: new Date(filter.since) } : {}),
      ...(filter.until ? { lt: new Date(filter.until) } : {}),
    };
    const where = {
      ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
      ...(filter.repo ? { repo: filter.repo } : {}),
      ...(Object.keys(range).length > 0 ? { createdAt: range } : {}),
    };
    const limit = clampSiblingUsageLimit(filter.limit);
    const pageWhere = cursor
      ? { AND: [where, cursorWhere(cursor, "asc")] }
      : where;
    const fetched = await this.prisma.reviewerOutcome.findMany({
      where: pageWhere,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        prRecordId: true,
        passKey: true,
        repo: true,
        reviewerType: true,
        siblingMode: true,
        siblingsOffered: true,
        siblingsOpened: true,
        privateScanStatus: true,
        privateScanReason: true,
        privateScanMs: true,
        createdAt: true,
      },
      take: limit + 1,
    });
    const hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;
    const last = rows[rows.length - 1];
    return {
      rows,
      nextCursor:
        hasMore && last
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
          : null,
    };
  }
}
