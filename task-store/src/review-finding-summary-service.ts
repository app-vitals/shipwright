/**
 * task-store/src/review-finding-summary-service.ts
 * ReviewFindingSummaryService: grouped counts of ReviewFinding rows (the
 * quality dashboard's severity / category / reviewer / verification views) in one
 * SQL aggregation, so the metrics service never pages the whole export.
 *
 * Dimensions (`groupBy`): severity, category, reviewer, verification, repo; plus an
 * optional time bucket (`day` | `week`) on createdAt, in UTC. A week starts on
 * Monday (ISO week); a bucket is reported as its start date, `YYYY-MM-DD`.
 *
 * - A null `severity` or `category` is the group `not recorded`.
 * - `reviewer`: `reviewers` is an array, so a finding naming several reviewers
 *   counts once under each of them; an empty array is `not recorded`.
 * - `verification` is derived from the recorded `posted` and `verification`
 *   fields, first match wins: `posted` (posted = true), `dropped` (the
 *   verifier dropped it), `verified, not posted` (verified but cut by the
 *   confidence floor or cap), `unverified` (the verifier did not run or
 *   failed). It is never null. It is not the `outcome` that `GET
 *   /review-findings` derives (fixed / rejected / open at merge / ...).
 * - `total` counts distinct matching findings, so it does not double-count
 *   when `reviewer` is a dimension (group counts then sum to more than it).
 *
 * Every value reaches Postgres as a bound parameter; the only SQL text is
 * fixed fragments chosen from the whitelists below. Scope: `accountId` (a
 * string restricts, including the empty no-access sentinel; null =
 * unrestricted) and `repos` (null = every repo; [] matches nothing).
 */

import { BadRequestError } from "./errors.ts";
import { Prisma, type PrismaClient } from "./index.ts";

export const NOT_RECORDED = "not recorded";

export const SUMMARY_DIMENSIONS = [
  "severity",
  "category",
  "reviewer",
  "verification",
  "repo",
] as const;
export type SummaryDimension = (typeof SUMMARY_DIMENSIONS)[number];

export const SUMMARY_BUCKETS = ["day", "week"] as const;
export type SummaryBucket = (typeof SUMMARY_BUCKETS)[number];

export interface ReviewFindingScope {
  accountId: string | null;
  repos: string[] | null;
}

export interface ReviewFindingSummaryFilter {
  groupBy: SummaryDimension[];
  bucket?: SummaryBucket;
  repo?: string;
  /** ISO timestamp; only findings created at or after it. */
  from?: string;
  /** ISO timestamp; only findings created before it. */
  to?: string;
}

export interface ReviewFindingSummaryGroup {
  key: Partial<Record<SummaryDimension, string>>;
  /** Start date (UTC, `YYYY-MM-DD`) of the day or ISO week; set with `bucket`. */
  bucket?: string;
  count: number;
}

export interface ReviewFindingSummaryResult {
  groupBy: SummaryDimension[];
  bucket: SummaryBucket | null;
  groups: ReviewFindingSummaryGroup[];
  total: number;
}

export interface ReviewFindingSummaryServiceLike {
  summary(
    scope: ReviewFindingScope,
    filter: ReviewFindingSummaryFilter,
  ): Promise<ReviewFindingSummaryResult>;
}

/** Parse `groupBy` (comma-separated and/or repeated); 400 on an unknown name. */
export function parseGroupBy(raw: string[]): SummaryDimension[] {
  const out: SummaryDimension[] = [];
  for (const part of raw.flatMap((r) => r.split(","))) {
    const name = part.trim();
    if (name === "") continue;
    if (!(SUMMARY_DIMENSIONS as readonly string[]).includes(name)) {
      throw new BadRequestError(
        `groupBy must be one of ${SUMMARY_DIMENSIONS.join(", ")}; got "${name}"`,
      );
    }
    if (!out.includes(name as SummaryDimension)) {
      out.push(name as SummaryDimension);
    }
  }
  return out;
}

export function parseBucket(
  raw: string | undefined,
): SummaryBucket | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!(SUMMARY_BUCKETS as readonly string[]).includes(raw)) {
    throw new BadRequestError(
      `bucket must be one of ${SUMMARY_BUCKETS.join(", ")}`,
    );
  }
  return raw as SummaryBucket;
}

function parseTime(name: string, raw: string): Date {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new BadRequestError(`${name} must be a valid ISO timestamp`);
  }
  return d;
}

const nr = Prisma.sql`${NOT_RECORDED}`;

/** SQL expression per dimension; fixed text, values are bound parameters. */
const DIMENSION_SQL: Record<SummaryDimension, Prisma.Sql> = {
  severity: Prisma.sql`COALESCE(f."severity", ${nr})`,
  category: Prisma.sql`COALESCE(f."category", ${nr})`,
  reviewer: Prisma.sql`COALESCE(rv.reviewer, ${nr})`,
  repo: Prisma.sql`f."repo"`,
  verification: Prisma.sql`CASE
    WHEN f."posted" THEN 'posted'
    WHEN f."verification" = 'dropped' THEN 'dropped'
    WHEN f."verification" = 'verified' THEN 'verified, not posted'
    ELSE 'unverified' END`,
};

const BUCKET_SQL: Record<SummaryBucket, Prisma.Sql> = {
  // createdAt is a UTC `timestamp` column; date_trunc('week') starts on Monday.
  day: Prisma.sql`to_char(date_trunc('day', f."createdAt"), 'YYYY-MM-DD')`,
  week: Prisma.sql`to_char(date_trunc('week', f."createdAt"), 'YYYY-MM-DD')`,
};

type GroupRow = Record<string, string | bigint | number | null>;

export class ReviewFindingSummaryService
  implements ReviewFindingSummaryServiceLike
{
  constructor(private readonly prisma: PrismaClient) {}

  async summary(
    scope: ReviewFindingScope,
    filter: ReviewFindingSummaryFilter,
  ): Promise<ReviewFindingSummaryResult> {
    const dims = filter.groupBy;
    const bucket = filter.bucket ?? null;
    if (dims.length === 0 && bucket === null) {
      throw new BadRequestError("groupBy or bucket is required");
    }
    const from = filter.from ? parseTime("from", filter.from) : undefined;
    const to = filter.to ? parseTime("to", filter.to) : undefined;
    const empty = { groupBy: dims, bucket, groups: [], total: 0 };
    if (scope.repos !== null) {
      if (scope.repos.length === 0) return empty;
      if (filter.repo && !scope.repos.includes(filter.repo)) return empty;
    }

    const conds: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (scope.accountId !== null) {
      conds.push(Prisma.sql`f."accountId" = ${scope.accountId}`);
    }
    if (scope.repos !== null) {
      conds.push(Prisma.sql`f."repo" = ANY(${scope.repos}::text[])`);
    }
    if (filter.repo) conds.push(Prisma.sql`f."repo" = ${filter.repo}`);
    if (from) conds.push(Prisma.sql`f."createdAt" >= ${from}`);
    if (to) conds.push(Prisma.sql`f."createdAt" < ${to}`);
    const where = Prisma.join(conds, " AND ");

    // One output row per finding, or per (finding, reviewer) when grouping by
    // reviewer; an empty reviewers array yields a single NULL reviewer.
    const reviewerJoin = dims.includes("reviewer")
      ? Prisma.sql`LEFT JOIN LATERAL unnest(
          CASE WHEN cardinality(f."reviewers") = 0
            THEN ARRAY[NULL]::text[] ELSE f."reviewers" END
        ) AS rv(reviewer) ON TRUE`
      : Prisma.empty;

    const selects: Prisma.Sql[] = [];
    const groupCols: Prisma.Sql[] = [];
    if (bucket) {
      selects.push(Prisma.sql`${BUCKET_SQL[bucket]} AS "bucket"`);
      groupCols.push(Prisma.sql`"bucket"`);
    }
    dims.forEach((d, i) => {
      selects.push(Prisma.sql`${DIMENSION_SQL[d]} AS ${Prisma.raw(`"d${i}"`)}`);
      groupCols.push(Prisma.raw(`"d${i}"`));
    });
    const groupList = Prisma.join(groupCols, ", ");

    const [rows, totals] = await Promise.all([
      this.prisma.$queryRaw<GroupRow[]>(Prisma.sql`
        SELECT ${Prisma.join(selects, ", ")}, COUNT(*) AS "count"
        FROM "ReviewFinding" f
        ${reviewerJoin}
        WHERE ${where}
        GROUP BY ${groupList}
        ORDER BY ${groupList}`),
      this.prisma.$queryRaw<{ total: bigint | number }[]>(Prisma.sql`
        SELECT COUNT(*) AS "total" FROM "ReviewFinding" f WHERE ${where}`),
    ]);

    const groups = rows.map((r): ReviewFindingSummaryGroup => {
      const key: Partial<Record<SummaryDimension, string>> = {};
      dims.forEach((d, i) => {
        key[d] = String(r[`d${i}`]);
      });
      return {
        key,
        ...(bucket ? { bucket: String(r.bucket) } : {}),
        count: Number(r.count),
      };
    });
    return {
      groupBy: dims,
      bucket,
      groups,
      total: Number(totals[0]?.total ?? 0),
    };
  }
}
