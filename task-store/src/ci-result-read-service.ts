/**
 * task-store/src/ci-result-read-service.ts
 * CiResultReadService — the read side of CiCheckResult (pipeline-friction 3.2):
 * a filtered list and a summary grouped by workflow name and phase. Writes
 * nothing; the rows are written through PATCH /prs/:id (pipeline-friction 2.2).
 *
 * Definitions:
 *   - failedFirstAttempt = results with a verdict (the verdict is set only
 *     when attempt 1 failed, see ci-verdict.ts); flake / real / unknown count
 *     those verdicts.
 *   - denominator = flake + real. flakeRate = flake / denominator, null when
 *     the denominator is 0 (a rate built on no informative reruns is not 0).
 *   - unknownShare = unknown / failedFirstAttempt, null when none failed. It
 *     shows how much of the failures had no informative rerun.
 *   - The time window filters on createdAt (when the result was first stored).
 *
 * Every read takes the caller's Principal and is scoped by it: `accountId`
 * (a string, including the empty no-access sentinel, restricts; null =
 * unrestricted) and `repos` (null = unrestricted; an array restricts, []
 * matches nothing).
 */

import type { Principal } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import type { CiCheckResult, PrismaClient } from "./index.ts";
import { cursorWhere, decodeCursor, encodeCursor } from "./lib/cursor.ts";

export type CiResultPhase = "pre_merge" | "post_merge";
export type CiResultVerdict = "flake" | "real" | "unknown";

export interface CiSummaryFilter {
  repo?: string;
  workflowName?: string;
  phase?: CiResultPhase;
  /** ISO timestamp; only results first stored at or after it. */
  since?: string;
  /** ISO timestamp; only results first stored before it. */
  until?: string;
}

export interface CiResultListFilter extends CiSummaryFilter {
  verdict?: CiResultVerdict;
  limit?: number;
  cursor?: string;
}

export interface CiResultListResult {
  results: CiCheckResult[];
  total: number;
  nextCursor: string | null;
}

export interface CiSummaryGroup {
  workflowName: string;
  phase: CiResultPhase;
  failedFirstAttempt: number;
  flake: number;
  real: number;
  unknown: number;
  /** flake / (flake + real); null when the denominator is 0. */
  flakeRate: number | null;
  /** flake + real: the number of reruns the rate is built on. */
  denominator: number;
  /** unknown / failedFirstAttempt; null when nothing failed first attempt. */
  unknownShare: number | null;
}

export interface CiSummaryResult {
  groups: CiSummaryGroup[];
}

export interface CiResultReadServiceLike {
  list(
    principal: Principal,
    filter: CiResultListFilter,
  ): Promise<CiResultListResult>;
  summary(
    principal: Principal,
    filter: CiSummaryFilter,
  ): Promise<CiSummaryResult>;
}

export const DEFAULT_CI_LIST_LIMIT = 50;
export const MAX_CI_LIST_LIMIT = 200;

function parseTime(name: string, raw: string): Date {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new BadRequestError(`${name} must be a valid ISO timestamp`);
  }
  return d;
}

export class CiResultReadService implements CiResultReadServiceLike {
  constructor(private prisma: PrismaClient) {}

  /** Where clause for the scope and shared filters; null = matches nothing. */
  private where(
    principal: Principal,
    f: CiSummaryFilter,
  ): Record<string, unknown> | null {
    if (principal.repos !== null) {
      if (principal.repos.length === 0) return null;
      if (f.repo && !principal.repos.includes(f.repo)) return null;
    }
    const created: Record<string, Date> = {};
    if (f.since) created.gte = parseTime("since", f.since);
    if (f.until) created.lt = parseTime("until", f.until);
    return {
      ...(principal.accountId !== null
        ? { accountId: principal.accountId }
        : {}),
      ...(principal.repos !== null ? { repo: { in: principal.repos } } : {}),
      ...(f.repo ? { repo: f.repo } : {}),
      ...(f.workflowName ? { workflowName: f.workflowName } : {}),
      ...(f.phase ? { phase: f.phase } : {}),
      ...(Object.keys(created).length > 0 ? { createdAt: created } : {}),
    };
  }

  async list(
    principal: Principal,
    filter: CiResultListFilter,
  ): Promise<CiResultListResult> {
    const base = this.where(principal, filter);
    if (base === null) return { results: [], total: 0, nextCursor: null };
    const limit = Math.min(
      Math.max(filter.limit ?? DEFAULT_CI_LIST_LIMIT, 1),
      MAX_CI_LIST_LIMIT,
    );
    const where = filter.verdict ? { ...base, verdict: filter.verdict } : base;
    const pageWhere =
      filter.cursor !== undefined
        ? { AND: [where, cursorWhere(decodeCursor(filter.cursor), "desc")] }
        : where;
    const [fetched, total] = await this.prisma.$transaction([
      this.prisma.ciCheckResult.findMany({
        where: pageWhere,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      }),
      this.prisma.ciCheckResult.count({ where }),
    ]);
    const hasMore = fetched.length > limit;
    const results = hasMore ? fetched.slice(0, limit) : fetched;
    const last = results[results.length - 1];
    return {
      results,
      total,
      nextCursor:
        hasMore && last
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
          : null,
    };
  }

  async summary(
    principal: Principal,
    filter: CiSummaryFilter,
  ): Promise<CiSummaryResult> {
    const base = this.where(principal, filter);
    if (base === null) return { groups: [] };
    const rows = await this.prisma.ciCheckResult.groupBy({
      by: ["workflowName", "phase", "verdict"],
      where: base,
      _count: { _all: true },
    });
    const groups = new Map<string, CiSummaryGroup>();
    for (const row of rows) {
      const key = `${row.workflowName}\u0000${row.phase}`;
      let g = groups.get(key);
      if (!g) {
        g = {
          workflowName: row.workflowName,
          phase: row.phase,
          failedFirstAttempt: 0,
          flake: 0,
          real: 0,
          unknown: 0,
          flakeRate: null,
          denominator: 0,
          unknownShare: null,
        };
        groups.set(key, g);
      }
      // A null verdict is a first attempt that did not fail: not counted.
      if (row.verdict === null) continue;
      g[row.verdict] += row._count._all;
      g.failedFirstAttempt += row._count._all;
    }
    for (const g of groups.values()) {
      g.denominator = g.flake + g.real;
      g.flakeRate = g.denominator > 0 ? g.flake / g.denominator : null;
      g.unknownShare =
        g.failedFirstAttempt > 0 ? g.unknown / g.failedFirstAttempt : null;
    }
    return {
      groups: [...groups.values()].sort(
        (a, b) =>
          a.workflowName.localeCompare(b.workflowName) ||
          a.phase.localeCompare(b.phase),
      ),
    };
  }
}
