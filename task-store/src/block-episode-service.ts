/**
 * task-store/src/block-episode-service.ts
 *
 * Opens and closes block episodes (pipeline-friction 1.2). Storage only: callers
 * decide when to open or close with `episodeAction` (block-episode.ts). Not wired
 * into TaskService / PullRequestService here; failure handling of the writes
 * belongs to the wiring task.
 *
 * Reason code, resolver and group key come from reason-code.ts. Duration is never
 * stored; use `episodeDurationMs` on read.
 */

import type { Principal } from "./access-policy.ts";
import type { BlockEndedBy, ReasonSource } from "./block-episode.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { cursorWhere, decodeCursor, encodeCursor } from "./lib/cursor.ts";
import type { PrismaClient } from "./prisma-client.ts";
import {
  type ClassifiedReason,
  categoryFor,
  classifyBlockReason,
  deriveReasonCode,
  parseMainRedGroupKey,
  REASON_CATEGORY_NAMES,
  type ReasonCategory,
  type ResolverOrUnknown,
  resolverFor,
  UNCLASSIFIED,
} from "./reason-code.ts";

type Db = Pick<PrismaClient, "blockEpisode">;

export type BlockSubjectKindName = "task" | "pull_request";

export interface OpenEpisodeInput {
  accountId: string;
  subjectKind: BlockSubjectKindName;
  subjectId: string;
  repo: string;
  /** Raw block reason text; blank or null is stored with code `none`. */
  reasonText?: string | null;
  /** Explicit code from the writer; wins over parsing the text. */
  reasonCode?: string | null;
  /** Check name when the caller knows it; otherwise derived from the text. */
  checkName?: string | null;
  /** The record's `hitl` flag at the moment it blocked. */
  hitl: boolean;
  /** How the reason arrived; null or omitted when the switch is off. */
  reasonSource?: ReasonSource | null;
  /** Method of the write that opened the episode. */
  startedMethod?: string | null;
  at?: Date;
}

export interface BlockEpisodeRow {
  id: string;
  accountId: string;
  subjectKind: BlockSubjectKindName;
  subjectId: string;
  repo: string;
  reasonCode: string;
  reasonText: string | null;
  checkName: string | null;
  resolver: string;
  hitl: boolean;
  groupKey: string | null;
  /** Null with the switch off, and on episodes opened before it was stored. */
  reasonSource: ReasonSource | null;
  /** Method of the opening write; null on episodes opened before it was stored. */
  startedMethod: string | null;
  startTime: Date;
  endTime: Date | null;
  endedBy: BlockEndedBy | null;
  /** Method and actor of the closing write; null while open or closed before they were stored. */
  endedMethod: string | null;
  endedActor: string | null;
}

/** What closed an episode. */
export interface EpisodeClosing {
  endedBy: BlockEndedBy;
  method: string;
  actor: string | null;
}

/** Group key for a `main_red` block: base commit plus failing check. */
export function mainRedGroupKey(baseCommit: string, check: string): string {
  return `main_red:${baseCommit}:${check}`;
}

/** The check a reason text names: the `main_red` signature, else a trailing `(check)`. */
export function deriveCheckName(
  text: string | null | undefined,
): string | null {
  const key = parseMainRedGroupKey(text);
  if (key) return key.check;
  const m = /\(([^()\s][^()]*)\)\s*$/.exec((text ?? "").trim());
  return m ? (m[1] as string) : null;
}

/** End minus start in ms; null while the episode is open. Computed on read. */
export function episodeDurationMs(e: {
  startTime: Date;
  endTime: Date | null;
}): number | null {
  return e.endTime ? e.endTime.getTime() - e.startTime.getTime() : null;
}

// ─── Reads (pipeline-friction 3.1) ───────────────────────────────────────────

/** Caller identity; the service applies its account and repo scope. */
export type BlockEpisodeScope = Principal;

export interface BlockEpisodeFilter {
  repo?: string;
  /** Additional repos (repeatable `repo` on the summary); merged with `repo`. */
  repos?: string[];
  /** Start-time window, inclusive on both ends. */
  from?: Date;
  to?: Date;
  category?: ReasonCategory;
  subjectKind?: BlockSubjectKindName;
}

export interface ListEpisodesQuery extends BlockEpisodeFilter {
  reasonCode?: string;
  resolver?: string;
  /** Narrow to one subject id (a task id, or a PR record id). */
  subjectId?: string;
  state?: "open" | "closed";
  limit?: number;
  /** Opaque keyset cursor on (startTime, id), newest first. */
  cursor?: string;
}

/** A row as read: code, resolver and category come from `classifyBlockReason`. */
export type ClassifiedEpisodeRow = BlockEpisodeRow & {
  category: ReasonCategory;
};

export type BlockEpisodeListItem = ClassifiedEpisodeRow & {
  /** End minus start; for an open episode, elapsed time to the injected clock's now. */
  durationMs: number;
};

export interface BlockSummaryGroup {
  key: string;
  episodes: number;
  /** Distinct non-null group keys among the episodes. */
  groupKeys: number;
  open: number;
  totalDurationMs: number;
  medianDurationMs: number;
  p90DurationMs: number;
}

export type BlockReasonSummaryGroup = BlockSummaryGroup & {
  category: ReasonCategory;
  /** Who is expected to clear a block with this code. */
  resolver: ResolverOrUnknown;
};

/** One week of the summary trend, Monday start in the reporting time zone. */
export interface BlockTrendWeek {
  /** Monday of the week, YYYY-MM-DD. */
  weekStart: string;
  /** Categories with an episode started that week; empty for a quiet week. */
  categories: {
    category: ReasonCategory;
    episodes: number;
    totalDurationMs: number;
  }[];
}

/** How the reasons of the summarised episodes arrived (block-reasons 5.5). */
export interface BlockReasonSources {
  sent: number;
  parsed: number;
  missing: number;
  /** Episodes with no recorded source; in none of the three counts above. */
  notRecorded: number;
  /** `missing` episodes by writing method (`unknown` when none was stored). */
  missingByMethod: { method: string; episodes: number }[];
}

export interface BlockSummary {
  byReasonCode: BlockReasonSummaryGroup[];
  byResolver: BlockSummaryGroup[];
  /** Keys are the `endedBy` values, plus `open` for episodes not yet ended. */
  byEndedBy: BlockSummaryGroup[];
  byCategory: BlockSummaryGroup[];
  trend: BlockTrendWeek[];
  reasonSources: BlockReasonSources;
}

export interface BlockEpisodeReadServiceLike {
  list(
    query: ListEpisodesQuery,
    scope: BlockEpisodeScope,
  ): Promise<{
    episodes: BlockEpisodeListItem[];
    total: number;
    nextCursor: string | null;
  }>;
  summary(
    query: BlockEpisodeFilter,
    scope: BlockEpisodeScope,
  ): Promise<BlockSummary>;
}

export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 500;

/** The zone the metrics reads report in; trend weeks follow its calendar. */
const REPORTING_TZ = "America/Los_Angeles";
/** Ten years; a wider trend window keeps only its latest weeks. */
export const MAX_TREND_WEEKS = 520;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", { timeZone: REPORTING_TZ });

/**
 * Monday (YYYY-MM-DD) of the reporting-zone week holding `at`. Calendar-date
 * arithmetic on the local day, so DST does not move a boundary.
 */
function weekStartOf(at: Date): string {
  const d = new Date(`${DAY_FORMAT.format(at)}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

function groupRows<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  return groups;
}

/**
 * Every week from `from` (else the earliest row) to `to`, no gaps. The window
 * is held to 1970 onwards and to its latest MAX_TREND_WEEKS weeks, so an
 * "all time" range cannot build an unbounded list.
 */
function weeklyTrend(
  rows: { e: ClassifiedEpisodeRow; ms: number }[],
  from: Date | undefined,
  to: Date,
): BlockTrendWeek[] {
  const requested =
    from?.getTime() ??
    rows.reduce((min, r) => Math.min(min, r.e.startTime.getTime()), Infinity);
  const start = Math.max(
    requested,
    to.getTime() - (MAX_TREND_WEEKS - 1) * WEEK_MS,
    0,
  );
  if (start > to.getTime()) return [];

  const byWeek = groupRows(rows, (r) => weekStartOf(r.e.startTime));
  const last = weekStartOf(to);
  const weeks: BlockTrendWeek[] = [];
  const monday = new Date(`${weekStartOf(new Date(start))}T00:00:00.000Z`);
  let weekStart = monday.toISOString().slice(0, 10);
  while (weekStart <= last) {
    const byCategory = groupRows(
      byWeek.get(weekStart) ?? [],
      (r) => r.e.category,
    );
    weeks.push({
      weekStart,
      categories: REASON_CATEGORY_NAMES.flatMap((category) => {
        const g = byCategory.get(category);
        return g
          ? [
              {
                category,
                episodes: g.length,
                totalDurationMs: g.reduce((a, r) => a + r.ms, 0),
              },
            ]
          : [];
      }),
    });
    monday.setUTCDate(monday.getUTCDate() + 7);
    weekStart = monday.toISOString().slice(0, 10);
  }
  return weeks;
}

/** Nearest-rank percentile (p in (0,1]) over an ascending-sorted array. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] as number;
}

/** Median over an ascending-sorted array; mean of the middle pair when even, rounded. */
export function median(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = n >> 1;
  return n % 2
    ? (sorted[mid] as number)
    : Math.round(((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2);
}

/** Counts by `reasonSource`, and the `missing` ones by writing method. */
export function summarizeReasonSources(
  rows: Pick<BlockEpisodeRow, "reasonSource" | "startedMethod">[],
): BlockReasonSources {
  const count = (source: ReasonSource | null) =>
    rows.filter((r) => (r.reasonSource ?? null) === source).length;
  const missing = rows.filter((r) => r.reasonSource === "missing");
  return {
    sent: count("sent"),
    parsed: count("parsed"),
    missing: missing.length,
    notRecorded: count(null),
    missingByMethod: [
      ...groupRows(missing, (r) => r.startedMethod || "unknown").entries(),
    ]
      .map(([method, g]) => ({ method, episodes: g.length }))
      .sort(
        (a, b) => b.episodes - a.episodes || a.method.localeCompare(b.method),
      ),
  };
}

/** The filters that apply to the values re-read on the way out. */
interface ReasonFilter {
  reasonCode?: string;
  resolver?: string;
  category?: ReasonCategory;
}

function hasReasonFilter(f: ReasonFilter): boolean {
  return Boolean(f.reasonCode || f.resolver || f.category);
}

function matchesReason(c: ClassifiedReason, f: ReasonFilter): boolean {
  return (
    (!f.reasonCode || c.code === f.reasonCode) &&
    (!f.resolver || c.resolver === f.resolver) &&
    (!f.category || c.category === f.category)
  );
}

/** The row as read; the stored row is not changed. */
function classified(e: BlockEpisodeRow): ClassifiedEpisodeRow {
  const c = classifyBlockReason(e.reasonCode, e.reasonText);
  return {
    ...e,
    reasonCode: c.code,
    resolver: c.resolver,
    category: c.category,
  };
}

function summarize<E extends BlockEpisodeRow>(
  rows: { e: E; ms: number }[],
  keyOf: (e: E) => string,
): BlockSummaryGroup[] {
  return [...groupRows(rows, (r) => keyOf(r.e)).entries()]
    .map(([key, g]) => {
      const sorted = g.map((r) => r.ms).sort((a, b) => a - b);
      return {
        key,
        episodes: g.length,
        groupKeys: new Set(g.map((r) => r.e.groupKey).filter(Boolean)).size,
        open: g.filter((r) => r.e.endTime === null).length,
        totalDurationMs: sorted.reduce((a, b) => a + b, 0),
        medianDurationMs: median(sorted),
        p90DurationMs: percentile(sorted, 0.9),
      };
    })
    .sort((a, b) => b.episodes - a.episodes || a.key.localeCompare(b.key));
}

export class BlockEpisodeService implements BlockEpisodeReadServiceLike {
  constructor(
    private readonly prisma: Db,
    private readonly clock: Clock = SystemClock(),
  ) {}

  private scopeWhere(
    q: BlockEpisodeFilter,
    scope: BlockEpisodeScope,
  ): Record<string, unknown> | null {
    const requested = [
      ...new Set([...(q.repo ? [q.repo] : []), ...(q.repos ?? [])]),
    ];
    let repoFilter: Record<string, unknown> = {};
    if (scope.repos !== null) {
      const allowed =
        requested.length > 0
          ? requested.filter((r) => scope.repos?.includes(r))
          : scope.repos;
      if (allowed.length === 0) return null;
      repoFilter = { repo: { in: allowed } };
    } else if (requested.length === 1) {
      repoFilter = { repo: requested[0] };
    } else if (requested.length > 1) {
      repoFilter = { repo: { in: requested } };
    }
    return {
      ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      ...repoFilter,
      ...(q.subjectKind ? { subjectKind: q.subjectKind } : {}),
      ...(q.from || q.to
        ? {
            startTime: {
              ...(q.from ? { gte: q.from } : {}),
              ...(q.to ? { lte: q.to } : {}),
            },
          }
        : {}),
    };
  }

  /** `to`, but never later than now: weeks still to come are not buckets. */
  private trendEnd(to: Date | undefined): Date {
    const now = this.clock.now();
    return to && to < now ? to : now;
  }

  private durationMs(e: BlockEpisodeRow): number {
    const end = e.endTime ?? this.clock.now();
    return Math.max(0, end.getTime() - e.startTime.getTime());
  }

  /**
   * `where` narrowed to the rows whose re-read values match the filter. It has
   * to be part of the query, not applied to a page, so totals and cursors agree.
   * A stored code other than `unclassified` decides its values by itself; an
   * `unclassified` row is decided by its text, so those are matched by id.
   */
  private async reasonWhere(
    where: Record<string, unknown>,
    filter: ReasonFilter,
  ): Promise<Record<string, unknown>> {
    if (!hasReasonFilter(filter)) return where;
    const [stored, unread] = await Promise.all([
      this.prisma.blockEpisode.groupBy({ by: ["reasonCode"], where }),
      this.prisma.blockEpisode.findMany({
        where: { ...where, reasonCode: UNCLASSIFIED },
        select: { id: true, reasonText: true },
      }),
    ]);
    const codes = stored
      .map((s) => s.reasonCode)
      .filter(
        (code) =>
          code !== UNCLASSIFIED &&
          matchesReason(classifyBlockReason(code, null), filter),
      );
    const ids = unread
      .filter((e) =>
        matchesReason(classifyBlockReason(UNCLASSIFIED, e.reasonText), filter),
      )
      .map((e) => e.id);
    return {
      ...where,
      OR: [{ reasonCode: { in: codes } }, { id: { in: ids } }],
    };
  }

  /** Episodes newest first, within the caller's account and repo scope. */
  async list(
    query: ListEpisodesQuery,
    scope: BlockEpisodeScope,
  ): Promise<{
    episodes: BlockEpisodeListItem[];
    total: number;
    nextCursor: string | null;
  }> {
    const base = this.scopeWhere(query, scope);
    if (!base) return { episodes: [], total: 0, nextCursor: null };
    const narrowed = {
      ...base,
      ...(query.subjectId ? { subjectId: query.subjectId } : {}),
      ...(query.state === "open" ? { endTime: null } : {}),
      ...(query.state === "closed" ? { endTime: { not: null } } : {}),
    };
    const where = await this.reasonWhere(narrowed, query);
    const take = Math.min(
      Math.max(1, query.limit ?? DEFAULT_LIST_LIMIT),
      MAX_LIST_LIMIT,
    );
    const pageWhere =
      query.cursor !== undefined
        ? {
            AND: [
              where,
              cursorWhere(decodeCursor(query.cursor), "desc", "startTime"),
            ],
          }
        : where;
    // Fetch take+1 rows to learn whether another page exists.
    const [fetched, total] = await Promise.all([
      this.prisma.blockEpisode.findMany({
        where: pageWhere,
        orderBy: [{ startTime: "desc" }, { id: "desc" }],
        take: take + 1,
      }),
      this.prisma.blockEpisode.count({ where }),
    ]);
    const rows = (fetched as BlockEpisodeRow[]).slice(0, take);
    const last = rows[rows.length - 1];
    const nextCursor =
      fetched.length > take && last
        ? encodeCursor({ createdAt: last.startTime, id: last.id })
        : null;
    return {
      episodes: rows.map((e) => ({
        ...classified(e),
        durationMs: this.durationMs(e),
      })),
      total,
      nextCursor,
    };
  }

  /**
   * Summary over episodes started in the window, by reason code, by resolver,
   * by how they ended, by category and by week, and how their reasons arrived.
   * Percentiles are computed in process over the window's rows (nearest rank for
   * p90); open episodes count elapsed time to the injected clock's now.
   */
  async summary(
    query: BlockEpisodeFilter,
    scope: BlockEpisodeScope,
  ): Promise<BlockSummary> {
    const where = this.scopeWhere(query, scope);
    if (!where) {
      return {
        byReasonCode: [],
        byResolver: [],
        byEndedBy: [],
        byCategory: [],
        trend: [],
        reasonSources: summarizeReasonSources([]),
      };
    }
    const found = (await this.prisma.blockEpisode.findMany({
      where,
    })) as BlockEpisodeRow[];
    const rows = found
      .map(classified)
      .filter((e) => !query.category || e.category === query.category)
      .map((e) => ({ e, ms: this.durationMs(e) }));
    return {
      byReasonCode: summarize(rows, (e) => e.reasonCode).map((g) => ({
        ...g,
        category: categoryFor(g.key),
        resolver: resolverFor(g.key),
      })),
      byResolver: summarize(rows, (e) => e.resolver),
      byEndedBy: summarize(rows, (e) => e.endedBy ?? "open"),
      byCategory: summarize(rows, (e) => e.category),
      trend: weeklyTrend(rows, query.from, this.trendEnd(query.to)),
      reasonSources: summarizeReasonSources(rows.map((r) => r.e)),
    };
  }

  /**
   * Open an episode. If the subject already has an open one it is returned
   * unchanged, so a replayed open never double-counts.
   */
  async open(input: OpenEpisodeInput): Promise<BlockEpisodeRow> {
    const existing = await this.findOpen(
      input.accountId,
      input.subjectKind,
      input.subjectId,
    );
    if (existing) return existing;
    const text = input.reasonText ?? null;
    const reasonCode = deriveReasonCode(text, input.reasonCode);
    const mainRed =
      reasonCode === "main_red" ? parseMainRedGroupKey(text) : null;
    const row = await this.prisma.blockEpisode.create({
      data: {
        accountId: input.accountId,
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
        repo: input.repo,
        reasonCode,
        reasonText: text,
        checkName: input.checkName ?? deriveCheckName(text),
        resolver: resolverFor(reasonCode),
        hitl: input.hitl,
        groupKey: mainRed
          ? mainRedGroupKey(mainRed.baseCommit, mainRed.check)
          : null,
        reasonSource: input.reasonSource ?? null,
        startedMethod: input.startedMethod ?? null,
        startTime: input.at ?? new Date(),
      },
    });
    return row as BlockEpisodeRow;
  }

  /**
   * Close the subject's open episode. A subject with no open episode (blocked
   * before the migration, or already closed) is a no-op: returns 0, never throws.
   */
  async close(
    accountId: string,
    subjectKind: BlockSubjectKindName,
    subjectId: string,
    closing: EpisodeClosing,
    at: Date = new Date(),
  ): Promise<number> {
    const r = await this.prisma.blockEpisode.updateMany({
      where: { accountId, subjectKind, subjectId, endTime: null },
      data: {
        endTime: at,
        endedBy: closing.endedBy,
        endedMethod: closing.method,
        endedActor: closing.actor,
      },
    });
    return r.count;
  }

  async findOpen(
    accountId: string,
    subjectKind: BlockSubjectKindName,
    subjectId: string,
  ): Promise<BlockEpisodeRow | null> {
    const row = await this.prisma.blockEpisode.findFirst({
      where: { accountId, subjectKind, subjectId, endTime: null },
      orderBy: { startTime: "desc" },
    });
    return row as BlockEpisodeRow | null;
  }

  /** All episodes for a subject, oldest first. */
  async listForSubject(
    accountId: string,
    subjectKind: BlockSubjectKindName,
    subjectId: string,
  ): Promise<BlockEpisodeRow[]> {
    const rows = await this.prisma.blockEpisode.findMany({
      where: { accountId, subjectKind, subjectId },
      orderBy: { startTime: "asc" },
    });
    return rows as BlockEpisodeRow[];
  }
}
