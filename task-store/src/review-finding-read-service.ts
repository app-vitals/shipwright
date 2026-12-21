/**
 * task-store/src/review-finding-read-service.ts
 * ReviewFindingReadService: a paged, account-scoped list of ReviewFinding rows
 * over a createdAt window, for exports (metrics quality tab). Read-only; the
 * rows are written by ReviewPassService.
 *
 * Paging is keyset on (createdAt, id), oldest first, so a full walk of
 * `nextCursor` returns every finding exactly once and stays stable while new
 * findings are appended. The window is half-open: `from` inclusive, `to`
 * exclusive. Scope: `accountId` (a string, including the empty no-access
 * sentinel, restricts; null = unrestricted) and `repos` (null = every repo;
 * an array restricts, [] matches nothing).
 */

import type { Principal } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import type { PrismaClient, ReviewFinding } from "./index.ts";
import { cursorWhere, decodeCursor, encodeCursor } from "./lib/cursor.ts";
import {
  deriveFindingOutcome,
  type OutcomeLedgerEntry,
  type ReviewFindingOutcome,
} from "./review-finding-outcome.ts";
import { NOT_RECORDED } from "./review-finding-summary-service.ts";

export const DEFAULT_REVIEW_FINDING_LIMIT = 100;
export const MAX_REVIEW_FINDING_LIMIT = 500;

/** Caller identity; the service applies its account and repo scope. */
export type ReviewFindingScope = Principal;

export interface ReviewFindingListFilter {
  repo?: string;
  /** ISO timestamp; only findings created at or after it. */
  from?: string;
  /** ISO timestamp; only findings created before it. */
  to?: string;
  /** Group value as in the summary: `not recorded` matches a null severity. */
  severity?: string;
  /** Group value as in the summary: `not recorded` matches a null category. */
  category?: string;
  /** A reviewer name (a finding counts under each reviewer it names); `not recorded` matches none. */
  reviewer?: string;
  /** One of the summary's `verification` groups. */
  verification?: string;
  limit?: number;
  cursor?: string;
}

export const VERIFICATION_GROUPS = [
  "posted",
  "dropped",
  "verified, not posted",
  "unverified",
] as const;

function verificationWhere(group: string): Record<string, unknown> {
  switch (group) {
    case "posted":
      return { posted: true };
    case "dropped":
      return { posted: false, verification: "dropped" };
    case "verified, not posted":
      return { posted: false, verification: "verified" };
    case "unverified":
      return { posted: false, verification: "unverified" };
    default:
      throw new BadRequestError(
        `verification must be one of: ${VERIFICATION_GROUPS.join(", ")}`,
      );
  }
}

/**
 * A finding as the export returns it: no `originalText`, which can hold
 * private code and is read only by GET /prs/:id/review-passes.
 */
export type ReviewFindingExport = Omit<ReviewFinding, "originalText"> & {
  /** Derived on read from the patch ledger and PR state; never stored. */
  outcome: ReviewFindingOutcome;
};

export interface ReviewFindingListResult {
  findings: ReviewFindingExport[];
  total: number;
  nextCursor: string | null;
}

export interface ReviewFindingReadServiceLike {
  list(
    scope: ReviewFindingScope,
    filter: ReviewFindingListFilter,
  ): Promise<ReviewFindingListResult>;
}

function parseTime(name: string, raw: string): Date {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new BadRequestError(`${name} must be a valid ISO timestamp`);
  }
  return d;
}

export function clampReviewFindingLimit(limit: number | undefined): number {
  return Math.min(
    Math.max(limit ?? DEFAULT_REVIEW_FINDING_LIMIT, 1),
    MAX_REVIEW_FINDING_LIMIT,
  );
}

export class ReviewFindingReadService implements ReviewFindingReadServiceLike {
  constructor(private readonly prisma: PrismaClient) {}

  async list(
    scope: ReviewFindingScope,
    filter: ReviewFindingListFilter,
  ): Promise<ReviewFindingListResult> {
    const created: Record<string, Date> = {};
    if (filter.from) created.gte = parseTime("from", filter.from);
    if (filter.to) created.lt = parseTime("to", filter.to);
    const cursor =
      filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
    if (scope.repos !== null) {
      if (scope.repos.length === 0) {
        return { findings: [], total: 0, nextCursor: null };
      }
      if (filter.repo && !scope.repos.includes(filter.repo)) {
        return { findings: [], total: 0, nextCursor: null };
      }
    }
    const where = {
      ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
      ...(filter.repo ? { repo: filter.repo } : {}),
      ...(Object.keys(created).length > 0 ? { createdAt: created } : {}),
      ...(filter.severity
        ? {
            severity: filter.severity === NOT_RECORDED ? null : filter.severity,
          }
        : {}),
      ...(filter.category
        ? {
            category: filter.category === NOT_RECORDED ? null : filter.category,
          }
        : {}),
      ...(filter.reviewer
        ? {
            reviewers:
              filter.reviewer === NOT_RECORDED
                ? { isEmpty: true }
                : { has: filter.reviewer },
          }
        : {}),
      ...(filter.verification ? verificationWhere(filter.verification) : {}),
    };
    const limit = clampReviewFindingLimit(filter.limit);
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
    // `omit` keeps the column out of the query; the destructure keeps it out of
    // the response whatever the query returned.
    const page = (hasMore ? fetched.slice(0, limit) : fetched).map((row) => {
      const { originalText: _omitted, ...rest } = row as typeof row & {
        originalText?: unknown;
      };
      return rest;
    });
    const outcomes = await findingOutcomeResolver(this.prisma, page);
    const findings: ReviewFindingExport[] = page.map((row) => ({
      ...row,
      outcome: outcomes(row),
    }));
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
}

/**
 * Two queries for a set of findings (PR states, patch ledger rows), then a pure
 * per-finding derivation. Shared by the export list and the PR detail
 * expansion so both report the same outcome.
 */
export async function findingOutcomeResolver(
  prisma: PrismaClient,
  page: Omit<ReviewFinding, "originalText">[],
): Promise<(row: Omit<ReviewFinding, "originalText">) => ReviewFindingOutcome> {
  const prIds = [...new Set(page.map((f) => f.prRecordId))];
  const [prs, ledger] =
    prIds.length === 0
      ? [[], []]
      : await Promise.all([
          prisma.pullRequest.findMany({
            where: { id: { in: prIds } },
            select: { id: true, state: true },
          }),
          prisma.prFinding.findMany({
            where: {
              prRecordId: { in: prIds },
              source: "patch",
              disposition: { in: ["resolved", "rejected"] },
              ref: { startsWith: "thread:" },
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: {
              prRecordId: true,
              ref: true,
              disposition: true,
              at: true,
            },
          }),
        ]);
  const states = new Map(prs.map((p) => [p.id, p.state]));
  return (row) => {
    const prefix = row.threadId ? `thread:${row.threadId}@` : null;
    const entries: OutcomeLedgerEntry[] = prefix
      ? ledger
          .filter(
            (l) => l.prRecordId === row.prRecordId && l.ref.startsWith(prefix),
          )
          .map((l) => ({ disposition: l.disposition, at: l.at }))
      : [];
    return deriveFindingOutcome({
      posted: row.posted,
      threadId: row.threadId,
      prState: states.get(row.prRecordId),
      entries,
    });
  };
}
