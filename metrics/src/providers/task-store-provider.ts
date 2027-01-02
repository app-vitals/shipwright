/**
 * metrics/src/providers/task-store-provider.ts
 *
 * MetricsProvider backed by the Shipwright task store (tasks + PRs) and the
 * admin token-aggregation endpoints. Answers every MetricQuery kind by
 * aggregating client-side in TypeScript, emitting MetricTables. api.ts parses
 * the result positionally, so column shapes must remain stable across providers.
 *
 * Cron-run token aggregates feed the PR-outcome read.
 *
 * Where a metric genuinely has no task-store equivalent (e.g. files-changed,
 * retries, fix-cascade depth — those lived only in the now-removed PostHog
 * event stream), the column is kept and filled with a neutral empty value
 * (null/0) rather than dropped: every kind must return a valid table (AC#1).
 */

import { skippedStepCsvCells } from "../../../admin/src/coding/adherence-skipped-rows.ts";
import { resolveQueryRange } from "../formatters.ts";
import {
  type AdherenceCompare,
  type AdherenceItemRuns,
  type AdherenceReadFilters,
  type AdherenceSkipped,
  type AdherenceSummary,
  type AdherenceTrend,
  type AdminMetricsClient,
  AdminMetricsClientError,
  type CronRunTokenStats,
  type RunsSummary,
  type TokenAggregate,
} from "../lib/admin-metrics-client.ts";
import {
  type BlockedWork,
  buildBlockedWork,
  createReasonTextCounter,
  UNNAMED_CATEGORY,
  TOP_UNNAMED_TEXTS,
} from "../lib/blocked-work.ts";
import { type Clock, SystemClock } from "../lib/clock.ts";
import { CoalescingCache } from "../lib/coalescing-cache.ts";
import type { CsvCell } from "../lib/csv.ts";
import { deriveEntryPoint, type EntryPoint } from "../lib/entry-point.ts";
import {
  aggregatePerfectPrs,
  DEFAULT_MISSED_LIMIT,
  groupPerfectPrs,
  missedPerfectPrs,
  PERFECT_PR_ROW_FIELDS,
  type PerfectPrDetailRecord,
  qualityPrAnchor,
} from "../lib/perfect-pr.ts";
import { aggregateSiblingUsefulness } from "../lib/sibling-usefulness.ts";
import { computeStageNumbers } from "../lib/stage-metrics.ts";
import {
  CRON_BUCKETS,
  type CronBucket,
  classifyCronTask,
  cronBucketKey,
  isShipped,
  slotOf,
} from "../lib/system-cron-buckets.ts";
import {
  type BlockSubjectKind,
  DEFAULT_READINESS_CHANGE_WINDOW,
  inWindow,
  matchesRepo,
  type PrRecord,
  prAnchor,
  prOpenedAt,
  type ReadinessCatalogueRecord,
  type ReadinessSummaryRecord,
  type RepoScope,
  type ReviewPassSummaryRecord,
  type SystemCronRecord,
  type TaskRecord,
  type TaskStoreClient,
  taskAnchor,
} from "../lib/task-store-client.ts";
import type {
  BackToThePlan,
  DrillDownFilter,
  ExportGroup,
  FilteredCount,
  MetricQuery,
  MetricsProvider,
  MetricTable,
  PerfectPrGroupBy,
  PerfectPrMetrics,
  PerfectPrOptions,
  QualityExportGroup,
  QueryDateRange,
  Scope,
  SiblingUsefulnessMetrics,
  StageMetrics,
  SystemCronMetrics,
  SystemCronMetricsRow,
  TrendsGroupBy,
} from "../metrics-provider.ts";
import { DASHBOARD_TZ, OWN_SCOPE } from "../metrics-provider.ts";
import {
  groupOutcomes,
  listPlans,
  taskEntryPoints,
  verdictIndex,
} from "./plan-grouping.ts";
import {
  accountScope,
  deriveSubset,
  isSupersetRead,
  type ReadFilter,
  readKey,
  repoKey,
  type WindowedRead,
  windowedReadKey,
} from "./task-store-reads.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A repo's latest coverage snapshot older than this is flagged `stale`. */
const COVERAGE_STALE_DAYS = 14;
/** Page size of the skipped-steps export: the admin read's maximum. */
const SKIPPED_EXPORT_PAGE_SIZE = 1000;

// Completed / terminal statuses (treated as "completed").
const COMPLETED_STATUSES = new Set(["merged", "done", "deployed", "released"]);
const BLOCKED_STATUS = "blocked";

/**
 * Clean first review: the PR is merged, Shipwright-authored and was reviewed
 * at least once. A merged PR's history is final, so the count does not drift;
 * an open PR would count as clean until it is patched.
 */
function isReviewedShipwrightMerge(p: PrRecord): boolean {
  return (
    p.state === "merged" &&
    p.origin === "shipwright" &&
    (num(p.reviewCycles) ?? 0) >= 1
  );
}

/** Of the reviewed merges, those that never needed a patch cycle. */
function isCleanFirstReview(p: PrRecord): boolean {
  return (num(p.patchCycles) ?? 0) === 0;
}

/** [denominator, numerator] of clean first review over `prs`. */
function cleanFirstReviewCounts(prs: PrRecord[]): [number, number] {
  const reviewed = prs.filter(isReviewedShipwrightMerge);
  return [reviewed.length, reviewed.filter(isCleanFirstReview).length];
}

// Zero aggregates for graceful degradation when admin stats endpoints fail.
const ZERO_AGG: TokenAggregate = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
};

const ZERO_CRON_STATS: CronRunTokenStats = {
  totals: ZERO_AGG,
  byAgent: [],
  byCron: [],
  byModel: [],
  daily: [],
  byCronModel: [],
  byPhase: [],
};

/** Summary columns appended by operationsFields(), in the same order. */
const OPERATIONS_COLUMNS = [
  "merged_prs_total",
  "shipwright_prs_merged_7d",
  "cron_tasks_created",
  "cron_tasks_shipped",
  "avg_merge_to_deployed_hours",
  "merge_to_deployed_tasks",
  "waiting_on_person",
  "no_coverage_repos",
];

// ─── Value helpers ────────────────────────────────────────────────────────────

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

function avg(values: Array<number | null>): number | null {
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function sum(values: Array<number | null>): number {
  return values.reduce<number>((a, b) => a + (b ?? 0), 0);
}

// One shared formatter: toLocaleDateString builds a new Intl formatter on every
// call, which dominates bucketing thousands of rows.
const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: DASHBOARD_TZ,
});

export function dayBucket(ts: string): string {
  const d = new Date(ts);
  // Same result toLocaleDateString gave for an unparseable timestamp.
  return Number.isNaN(d.getTime()) ? "Invalid Date" : DAY_FORMAT.format(d);
}

const HOUR_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: DASHBOARD_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

/**
 * Hour bucket in DASHBOARD_TZ, formatted `YYYY-MM-DDTHH:00` (local wall-clock
 * hour). Sorts lexicographically in chronological order.
 */
export function hourBucket(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "Invalid Date";
  const parts: Record<string, string> = {};
  for (const { type, value } of HOUR_FORMAT.formatToParts(d)) {
    parts[type] = value;
  }
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:00`;
}

/**
 * Monday-anchored ISO-week bucket (YYYY-MM-DD of that week's Monday), derived
 * from the DASHBOARD_TZ calendar day. Pure string/UTC date arithmetic on the
 * already-resolved LA calendar date — no further timezone conversion needed.
 */
export function weekBucket(ts: string): string {
  const day = dayBucket(ts);
  const d = new Date(`${day}T00:00:00.000Z`);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMonday = (dow + 6) % 7;
  d.setUTCDate(d.getUTCDate() - daysSinceMonday);
  return d.toISOString().slice(0, 10);
}

// PR origin taxonomy (POM-1.1): shipwright | ci | dependency_bot | human |
// unknown | null. A null/missing/unrecognized origin normalizes to "unknown"
// — the merged-PRs-by-repo grouping's stated fallback bucket.
const KNOWN_PR_ORIGINS = new Set([
  "shipwright",
  "ci",
  "dependency_bot",
  "human",
]);

function normalizeOrigin(origin: string | null | undefined): string {
  return origin && KNOWN_PR_ORIGINS.has(origin) ? origin : "unknown";
}

function table(columns: string[], results: unknown[][]): MetricTable {
  return {
    columns,
    results,
    types: columns.map(() => "String"),
    hasMore: false,
    limit: 100,
  };
}

// ─── Task helpers ─────────────────────────────────────────────────────────────

const FEATURE_PREFIX_RE = /^[A-Z]+-[0-9]+\.[0-9]+$/;
function featurePrefix(id: string): string | null {
  if (!FEATURE_PREFIX_RE.test(id)) return null;
  const m = id.match(/^([A-Z]+)-/);
  return m ? m[1] : null;
}

function isCompleted(t: TaskRecord): boolean {
  return COMPLETED_STATUSES.has(t.status);
}

/** Cycle hours = (completedAt|mergedAt) - startedAt, in hours. */
function cycleHours(t: TaskRecord): number | null {
  const start = t.startedAt;
  const end = t.completedAt ?? t.mergedAt;
  if (!start || !end) return null;
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (Number.isNaN(ms)) return null;
  return ms / (1000 * 60 * 60);
}

/**
 * The single cycle-time calculation: mean of start-to-merge hours over tasks
 * with a positive duration (null when none). Used by the summary cycle-time
 * tile, the trends cycle-time series and the feature table hours column so
 * they can never disagree.
 */
export function avgPositiveCycleHours(tasks: TaskRecord[]): number | null {
  const positive = tasks
    .map(cycleHours)
    .filter((h): h is number => h !== null && h > 0);
  return positive.length
    ? positive.reduce((a, b) => a + b, 0) / positive.length
    : null;
}

type SimplifyCategory = {
  dry: number;
  deadCode: number;
  naming: number;
  complexity: number;
  consistency: number;
  /** Sum of the five categories — the headline "fixes" total. */
  total: number;
};

/** Per-category simplify fix totals (sums, not averages) for a task set. */
export function simplifyCategoryTotals(tasks: TaskRecord[]): SimplifyCategory {
  const dry = sum(tasks.map((t) => num(t.simplifyDry)));
  const deadCode = sum(tasks.map((t) => num(t.simplifyDeadCode)));
  const naming = sum(tasks.map((t) => num(t.simplifyNaming)));
  const complexity = sum(tasks.map((t) => num(t.simplifyComplexity)));
  const consistency = sum(tasks.map((t) => num(t.simplifyConsistency)));
  return {
    dry,
    deadCode,
    naming,
    complexity,
    consistency,
    total: dry + deadCode + naming + complexity + consistency,
  };
}

/** When a completed task lands, for day-bucketing. */
function completionTs(t: TaskRecord): string | null {
  return t.completedAt ?? t.mergedAt ?? null;
}

// ─── Cross-account merge ──────────────────────────────────────────────────────

/** Level at which a repo counts toward percentAtOrAboveFloor (task store rule). */
const READINESS_FLOOR_LEVEL = 3;

/**
 * Collapses repos that appear in more than one account into one row (the
 * newest score) and recomputes repoCount, staleCount, levelDistribution and
 * the percentage from the merged rows — counts are summed, the ratio is
 * recomputed from them, never averaged per account. A summary with no
 * duplicate repo is returned untouched.
 */
function mergeReadinessRepos(
  summary: ReadinessSummaryRecord,
): ReadinessSummaryRecord {
  const newest = new Map<string, ReadinessSummaryRecord["repos"][number]>();
  for (const r of summary.repos) {
    const cur = newest.get(r.repo);
    if (!cur || r.scoredAt > cur.scoredAt) newest.set(r.repo, r);
  }
  if (newest.size === summary.repos.length) return summary;
  const repos = [...newest.values()];
  const fresh = repos.filter((r) => !r.stale);
  const levelDistribution: Record<string, number> = {};
  for (const l of Object.keys(summary.levelDistribution)) {
    levelDistribution[l] = 0;
  }
  for (const r of fresh) {
    levelDistribution[String(r.level)] =
      (levelDistribution[String(r.level)] ?? 0) + 1;
  }
  const atFloor = fresh.filter((r) => r.level >= READINESS_FLOOR_LEVEL).length;
  return {
    ...summary,
    repos,
    repoCount: fresh.length,
    staleCount: repos.length - fresh.length,
    rescorePendingCount: repos.filter((r) => r.rescorePending).length,
    levelDistribution,
    percentAtOrAboveFloor:
      fresh.length === 0
        ? null
        : Math.round((atFloor / fresh.length) * 1000) / 10,
  };
}

/** Sums per-repo review-pass summaries into one row per reviewer type. */
function mergeReviewPassSummaries(
  parts: readonly ReviewPassSummaryRecord[],
): ReviewPassSummaryRecord {
  const byType = new Map<
    string,
    ReviewPassSummaryRecord["reviewers"][number]
  >();
  for (const part of parts) {
    for (const r of part.reviewers) {
      const cur = byType.get(r.reviewerType);
      if (!cur) {
        byType.set(r.reviewerType, { ...r });
        continue;
      }
      cur.passes += r.passes;
      cur.returned += r.returned;
      cur.survived += r.survived;
      cur.posted += r.posted;
      cur.caughtAlone += r.caughtAlone;
      cur.alsoRaised += r.alsoRaised;
    }
  }
  return {
    reviewers: [...byType.values()].sort((x, y) =>
      x.reviewerType.localeCompare(y.reviewerType),
    ),
  };
}

/**
 * The repos a provider's reads are narrowed to. A request's filter narrows a
 * repo-scoped provider's own repo, never widens it, so a public provider
 * scoped to `a/x` answers `repo=b/y` with nothing.
 */
function effectiveRepoScope(
  repo: string | undefined,
  filter: readonly string[] | undefined,
): RepoScope | undefined {
  if (filter === undefined) return repo;
  const unique = [...new Set(filter)];
  if (repo === undefined) return unique;
  return unique.includes(repo) ? repo : [];
}

// ─── Provider ─────────────────────────────────────────────────────────────────

export class TaskStoreProvider implements MetricsProvider {
  private readonly cache: CoalescingCache;
  /** Cache-key scope for account-wide reads (see accountScope()). */
  private readonly accountScope: string;

  /**
   * @param repo - optional `org/repo` scope. When set (public mode), every
   *   task/PR read is filtered to this repo. When omitted, all repos are
   *   included (the authenticated default).
   * @param cacheTtlMs - TTL (ms) for the coalescing cache backing every
   *   task-store read. Defaults to 60000ms (the server passes
   *   SHIPWRIGHT_METRICS_CACHE_TTL_MS). 0 disables retention while concurrent
   *   reads still share one in-flight fetch.
   * @param account - optional account id. Carried in every cache key so an
   *   all-accounts read is never served to a single-account request (or one
   *   account's to another). Omitted = all accounts; keys are unchanged. A
   *   query's own `account` overrides it (see forAccount()).
   * @param sharedCache - internal: the cache an account-scoped view shares
   *   with the provider that created it.
   * @param repoFilter - internal: the request's repeatable `repo` filter a
   *   view was created for (see forView()).
   */
  constructor(
    private readonly taskStore: TaskStoreClient,
    private readonly admin: AdminMetricsClient,
    private readonly clock: Clock = SystemClock(),
    private readonly repo?: string,
    private readonly cacheTtlMs = 60_000,
    private readonly account?: string,
    sharedCache?: CoalescingCache,
    private readonly repoFilter?: readonly string[],
  ) {
    this.cache =
      sharedCache ?? new CoalescingCache(this.clock, this.cacheTtlMs);
    this.accountScope = accountScope(account);
    this.repoScope = effectiveRepoScope(repo, repoFilter);
  }

  /**
   * The repos every read of this provider is narrowed to: the constructor's
   * `repo` (public mode), the request's repo filter, or both (the filter then
   * only narrows the constructor's repo). Undefined means every repo.
   */
  private readonly repoScope: RepoScope | undefined;

  private readonly views = new Map<string, TaskStoreProvider>();

  /**
   * The provider answering for `account`: this one when it already serves it,
   * otherwise a view over the same clients and cache. Cache keys carry the
   * account, so views never share an entry across accounts. `undefined` keeps
   * this provider's own scope; `null` means all accounts.
   */
  private forAccount(account: string | null | undefined): TaskStoreProvider {
    return this.forView(account, undefined);
  }

  /**
   * forAccount() plus a request's repo filter. `repos` undefined keeps this
   * provider's own repo scope; a list narrows every read of the view to those
   * repos (and, on a repo-scoped provider, to that repo only).
   */
  private forView(
    account: string | null | undefined,
    repos: readonly string[] | undefined,
  ): TaskStoreProvider {
    const sameAccount =
      account === undefined || (account ?? undefined) === this.account;
    const sameRepos = repos === undefined || repos === this.repoFilter;
    if (sameAccount && sameRepos) return this;
    const nextAccount = account === undefined ? this.account : account;
    const nextRepos = repos ?? this.repoFilter;
    const build = () =>
      new TaskStoreProvider(
        this.taskStore,
        this.admin,
        this.clock,
        this.repo,
        this.cacheTtlMs,
        nextAccount ?? undefined,
        this.cache,
        nextRepos,
      );
    // A repo-filtered view is built per request and never memoised: the repo
    // list is caller-supplied (also on the unauthenticated public routes), so
    // keying a long-lived map on it would grow without bound. The view is
    // cheap, and its reads still share this provider's bounded cache.
    if (nextRepos !== undefined) return build();
    const key = nextAccount ?? "";
    let view = this.views.get(key);
    if (!view) {
      view = build();
      this.views.set(key, view);
    }
    return view;
  }

  /** `{ accountId }` for a single-account read; undefined for all accounts. */
  private scope(): { accountId: string } | undefined {
    return this.account ? { accountId: this.account } : undefined;
  }

  async query(q: MetricQuery): Promise<MetricTable> {
    const view = this.forView(q.account, q.repos);
    if (view !== this) {
      return view.query({ ...q, ...OWN_SCOPE });
    }
    // Coverage: latest per repo is range-independent; the trend uses `range`.
    if (q.kind === "coverage") {
      return this.coverage(resolveQueryRange(q.range ?? "today", this.clock));
    }
    const win = resolveQueryRange(q.range, this.clock);
    switch (q.kind) {
      case "summary":
        return this.summary(win);
      case "trends":
        return this.trends(win, q.groupBy);
      case "featuresTasks":
        return this.featuresTasks(win);
      case "featuresCi":
        return this.featuresCi(win);
      case "mergedPrsByRepo":
        return this.mergedPrsByRepo(win, q.groupBy);
      case "prOutcomes":
        return this.prOutcomes(win);
    }
  }

  /**
   * System-cron work metrics (SCM-8.3): one row per registered cron, derived
   * from task status and linked-PR state only. Reads go through the metrics
   * service's own account-wide token (agent tokens would see only
   * assignee=agent OR repo IN agent repos), never the repo-scoped public
   * provider — so `this.repoScope` is deliberately not applied.
   */
  async readiness(
    scope: Scope,
    changeWindowDays: number = DEFAULT_READINESS_CHANGE_WINDOW,
  ): Promise<ReadinessSummaryRecord> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.readiness(OWN_SCOPE, changeWindowDays);
    // Fleet-wide, read with the service's own account-wide token — like
    // systemCrons(), the repo scope of a public provider is not applied.
    const summary = await this.cache.get(
      readKey({
        kind: "readiness",
        scope: this.accountScope,
        changeWindowDays,
      }),
      () =>
        this.taskStore.getReadinessSummary({
          ...this.scope(),
          changeWindowDays,
        }),
    );
    // LIMITATION: `trend` is passed through unmerged. The store's trend points
    // are per-week aggregates (percent + repoCount) with no per-repo detail,
    // so with all accounts selected a repo present in two accounts is counted
    // in each account's trend and cannot be de-duplicated here.
    return this.account ? summary : mergeReadinessRepos(summary);
  }

  /**
   * Export rows (metrics-operations-tab-6.2). Reads go straight to the task
   * store, never through the coalescing cache, so a file reflects the store as
   * of the request. Tasks are read a page at a time and yielded as they are
   * read. Cron outcomes reuse classifyCronTask, the system-crons buckets.
   */
  exportRows(
    scope: Scope,
    group: ExportGroup | QualityExportGroup,
    range: QueryDateRange,
  ): AsyncIterable<CsvCell[]> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.exportRows(OWN_SCOPE, group, range);
    const win = resolveQueryRange(range, this.clock);
    switch (group) {
      case "merged-prs":
        return this.exportMergedPrs(win);
      case "headline":
        return this.exportHeadline(win);
      case "system-crons":
        return this.exportSystemCrons(win);
      case "coverage":
        return this.exportCoverage(win);
      case "readiness":
        return this.exportReadiness();
      case "quality/perfect-pr":
        return this.exportPerfectPrs(win);
      case "quality/reviewers":
        return this.exportReviewerFindings(win);
      case "quality/plan":
        return this.exportPlanTasks(win);
      case "quality/adherence":
        return this.exportAdherence(range);
      case "quality/adherence-skipped":
        return this.exportSkippedSteps(range);
      case "quality/blocks":
        return this.exportBlockEpisodes(win);
    }
  }

  /**
   * One line per block episode started in the range, read a page at a time
   * and yielded as read. `duration_ms` of an open episode is its elapsed time.
   */
  private async *exportBlockEpisodes(win: {
    from: string;
    to: string;
  }): AsyncGenerator<CsvCell[]> {
    for await (const page of this.taskStore.listBlockEpisodePages({
      ...win,
      repo: this.repoScope,
      ...this.scope(),
    })) {
      for (const e of page) {
        yield [
          e.subjectKind,
          e.subjectId,
          e.repo,
          e.category,
          e.reasonCode,
          e.resolver,
          e.startTime,
          e.endTime,
          e.durationMs,
          e.endedBy,
          e.reasonText,
          e.reasonSource,
          e.startedMethod,
        ];
      }
    }
  }

  /**
   * One line per run and skipped step (and per unmeasured step with a stated
   * reason), from the admin service's paged skipped-steps read, for each
   * command in turn until `nextOffset` is null. Read fresh through the admin
   * client, like exportAdherence. A failed call, or a page the admin service
   * marks `truncated`, rejects and the stream errors, so the file lacks its
   * `# end` line.
   */
  private async *exportSkippedSteps(
    range: QueryDateRange,
  ): AsyncGenerator<CsvCell[]> {
    const win = resolveQueryRange(range, this.clock);
    const read = this.admin.adherenceSkippedSteps?.bind(this.admin);
    if (!read) throw new Error("skipped steps not available");
    // One command per read keeps each request small, and a run arriving
    // mid-export cannot shift the offsets of another command's rows.
    for (const command of ["dev-task", "review", "patch"]) {
      let offset: number | null = 0;
      while (offset !== null) {
        const page: AdherenceSkipped = await read({
          command,
          ...win,
          ...this.scope(),
          limit: SKIPPED_EXPORT_PAGE_SIZE,
          offset,
        });
        if (page.truncated) {
          throw new Error("skipped steps truncated: facts not fully read");
        }
        for (const row of page.rows) {
          yield skippedStepCsvCells(row);
        }
        offset = page.nextOffset;
      }
    }
  }

  /**
   * One line per command and step from the admin service's adherence summary
   * (no per-run rows exist). Read fresh through the admin client, bypassing the
   * coalescing cache; a failed call rejects and the stream errors, so the file
   * lacks its `# end` line.
   */
  private async *exportAdherence(
    range: QueryDateRange,
  ): AsyncGenerator<CsvCell[]> {
    const win = resolveQueryRange(range, this.clock);
    const summary = await this.admin.adherenceSummary({
      ...win,
      ...this.scope(),
    });
    for (const cmd of summary.commands) {
      for (const step of cmd.steps) {
        yield [
          cmd.command,
          step.title,
          step.proofKind,
          step.followed,
          step.skipped,
          step.skippedWithReason,
          step.skippedNoReason,
          step.unmeasured,
          // The summary aggregates many runs, so no single plugin version
          // applies to a row: the column is blank rather than a guess.
          null,
          // Blank when an older admin service sends no no-reason split.
          step.skippedNoReasonGiven,
          step.skippedNotRecorded,
        ];
      }
    }
  }

  /**
   * One line per review finding created in the range, read a page at a time
   * and yielded as read. The store's findings carry the PR record id, so the
   * PR number comes from a PR page walk (id -> number; null if unresolved).
   */
  private async *exportReviewerFindings(win: {
    from: string;
    to: string;
  }): AsyncGenerator<CsvCell[]> {
    const prNumbers = new Map<string, number>();
    for await (const page of this.taskStore.exportPrPages({
      repo: this.repo,
      accountId: this.account,
    })) {
      for (const p of page) {
        if (p.id && p.prNumber != null) prNumbers.set(p.id, p.prNumber);
      }
    }
    // A finding has no version of its own: the stamp is per review pass. Each
    // PR's passes are read once, the first time one of its findings is seen.
    const passVersions = new Map<string, Map<string, string | null>>();
    const passVersionOf = async (prRecordId: string, passKey: string) => {
      let passes = passVersions.get(prRecordId);
      if (!passes) {
        passes = new Map();
        const read = this.taskStore.reviewPassVersions?.bind(this.taskStore);
        if (read) {
          for (const p of await read({
            prRecordId,
            accountId: this.account,
          })) {
            passes.set(p.passKey, p.pluginVersion ?? null);
          }
        }
        passVersions.set(prRecordId, passes);
      }
      return passes.get(passKey) ?? null;
    };
    // The reader's `to` is exclusive; the range's end is inclusive, so step
    // one millisecond past it.
    const to = new Date(Date.parse(win.to) + 1).toISOString();
    for await (const page of this.taskStore.exportReviewFindingPages({
      repo: this.repo,
      accountId: this.account,
      from: win.from,
      to,
    })) {
      for (const f of page) {
        if (this.repo && f.repo !== this.repo) continue;
        yield [
          f.repo,
          prNumbers.get(f.prRecordId),
          f.passKey,
          f.reviewers.join(";"),
          f.verification,
          f.posted,
          f.file,
          f.line,
          f.title,
          f.severity ?? null,
          f.category ?? null,
          f.confidence ?? null,
          f.criteriaCoverage ?? null,
          await passVersionOf(f.prRecordId, f.passKey),
          f.threadId ?? null,
          f.outcome ?? null,
        ];
      }
    }
  }

  /**
   * One line per Shipwright PR placed in the range by its verdict anchor.
   * PRs are read a page at a time and yielded as read; linked tasks come from
   * a task page walk (the PR record carries neither task ids nor CI attempts).
   */
  private async *exportPerfectPrs(win: {
    from: string;
    to: string;
  }): AsyncGenerator<CsvCell[]> {
    const linked = new Map<
      string,
      {
        ids: string[];
        ciFix: number | null;
        entryPoint: EntryPoint;
        pluginVersion: string | null;
      }
    >();
    for await (const page of this.taskStore.exportTaskPages(this.scope())) {
      for (const t of page) {
        if (!t.repo || t.pr == null) continue;
        const key = `${t.repo}#${t.pr}`;
        // First task read wins the PR's starting point.
        const entry = linked.get(key) ?? {
          ids: [],
          ciFix: null,
          entryPoint: deriveEntryPoint(t),
          pluginVersion: t.pluginVersion ?? null,
        };
        entry.ids.push(t.id);
        if (t.ciFixAttempts != null) {
          entry.ciFix = (entry.ciFix ?? 0) + t.ciFixAttempts;
        }
        linked.set(key, entry);
      }
    }
    for await (const page of this.taskStore.exportPrPages({
      repo: this.repo,
      accountId: this.account,
      updatedSince: win.from,
    })) {
      for (const p of page) {
        if (p.origin !== "shipwright") continue;
        if (this.repo && p.repo !== this.repo) continue;
        if (!inWindow(qualityPrAnchor(p), win)) continue;
        const l = linked.get(`${p.repo}#${p.prNumber}`);
        yield [
          p.repo,
          p.prNumber,
          p.title,
          p.createdAt,
          p.mergedAt,
          p.commitsAtOpen,
          p.commitsAtMerge,
          l?.ciFix,
          p.reviewCycles,
          p.patchCycles,
          p.verdictCommits,
          p.verdictCi,
          p.verdictReview,
          p.verdictOutcome,
          p.verdictMissedParts?.join(";"),
          l?.ids.join(";"),
          l?.entryPoint ?? "unknown",
          // The PR's patch stamp when a patch cycle sent one, else the stamp of
          // its first linked task's dev-task hand-off. Blank when neither
          // carries one (older plugins).
          p.patchPluginVersion ?? l?.pluginVersion ?? null,
        ];
      }
    }
  }

  /**
   * One line per task in the range (the back-to-the-plan window), with the
   * verdict outcome of its pull request. PRs are read a page at a time and
   * only their outcome is kept; a task with no PR or no verdict has a blank
   * outcome.
   */
  private async *exportPlanTasks(win: {
    from: string;
    to: string;
  }): AsyncGenerator<CsvCell[]> {
    const outcomes = new Map<string, string>();
    for await (const page of this.taskStore.exportPrPages({
      repo: this.repo,
      accountId: this.account,
    })) {
      for (const p of page) {
        if (p.verdictOutcome) {
          outcomes.set(`${p.repo}#${p.prNumber}`, p.verdictOutcome);
        }
      }
    }
    // A PR's starting point is its first task's, and that task is read before
    // any later one, so a single streaming pass is enough.
    const prEntry = new Map<string, EntryPoint>();
    for await (const page of this.taskStore.exportTaskPages(this.scope())) {
      for (const t of page) {
        let entryPoint = deriveEntryPoint(t);
        if (t.repo && t.pr != null) {
          const key = `${t.repo}#${t.pr}`;
          const first = prEntry.get(key);
          if (first) entryPoint = first;
          else prEntry.set(key, entryPoint);
        }
        if (this.repo && t.repo !== this.repo) continue;
        if (!inWindow(taskAnchor(t as TaskRecord), win)) continue;
        yield [
          t.id,
          t.title,
          t.session,
          t.planDocumentId,
          t.specDocumentId,
          t.model,
          t.complexity,
          t.pr,
          t.repo && t.pr != null
            ? outcomes.get(`${t.repo}#${t.pr}`)
            : undefined,
          entryPoint,
        ];
      }
    }
  }

  private async *exportMergedPrs(win: {
    from: string;
    to: string;
  }): AsyncGenerator<CsvCell[]> {
    // Linked task: the task recording the PR (same repo and number).
    const taskByPr = new Map<string, string>();
    for await (const page of this.taskStore.exportTaskPages(this.scope())) {
      for (const t of page) {
        if (t.repo && t.pr != null) taskByPr.set(`${t.repo}#${t.pr}`, t.id);
      }
    }
    const prs = await this.taskStore.listPrs({
      ...win,
      state: "merged",
      repo: this.repo,
      accountId: this.account,
    });
    const merged = prs
      .filter((p) => p.mergedAt && inWindow(p.mergedAt, win))
      .sort((a, b) => (a.mergedAt ?? "").localeCompare(b.mergedAt ?? ""));
    for (const p of merged) {
      yield [
        p.repo,
        p.prNumber,
        p.title,
        p.origin,
        p.authorLogin,
        p.mergedAt,
        p.repo && p.prNumber != null
          ? taskByPr.get(`${p.repo}#${p.prNumber}`)
          : undefined,
      ];
    }
  }

  private async *exportHeadline(win: {
    from: string;
    to: string;
  }): AsyncGenerator<CsvCell[]> {
    for await (const page of this.taskStore.exportTaskPages(this.scope())) {
      for (const t of page) {
        if (!COMPLETED_STATUSES.has(t.status)) continue;
        if (this.repo && t.repo !== this.repo) continue;
        if (!inWindow(t.completedAt ?? t.mergedAt, win)) continue;
        yield [
          t.id,
          t.title,
          t.session,
          t.repo,
          t.source,
          t.status,
          t.model,
          t.complexity,
          t.startedAt,
          t.prCreatedAt,
          t.mergedAt,
          t.deployedAt,
          t.pr,
        ];
      }
    }
  }

  private async *exportSystemCrons(win: {
    from: string;
    to: string;
  }): AsyncGenerator<CsvCell[]> {
    const nowMs = this.clock.now().getTime();
    const prs = await this.taskStore.listPrsUpdatedSince(
      win.from,
      this.scope(),
    );
    const prByKey = new Map<string, PrRecord>();
    for (const p of prs) prByKey.set(`${p.repo}#${p.prNumber}`, p);
    for await (const page of this.taskStore.exportTaskPages(this.scope())) {
      for (const t of page) {
        if (t.source !== "system-cron" || !inWindow(t.createdAt, win)) continue;
        const pr =
          t.repo && t.pr != null ? prByKey.get(`${t.repo}#${t.pr}`) : undefined;
        yield [
          t.originRef,
          t.repo,
          classifyCronTask(t, pr, nowMs),
          t.pr,
          t.createdAt,
        ];
      }
    }
  }

  private async *exportCoverage(win: {
    from: string;
    to: string;
  }): AsyncGenerator<CsvCell[]> {
    const snaps = await this.taskStore.listCoverageHistory({
      repo: this.repo,
      since: win.from,
      accountId: this.account,
    });
    for (const s of snaps) {
      if (!inWindow(s.measuredAt, win)) continue;
      yield [
        s.repo,
        s.commitSha,
        s.linesCovered,
        s.linesTotal,
        s.branchesCovered,
        s.branchesTotal,
        s.functionsCovered,
        s.functionsTotal,
        s.measuredAt,
      ];
    }
  }

  /** One line per repo and failing check; a repo with none gets one line with its level. */
  private async *exportReadiness(): AsyncGenerator<CsvCell[]> {
    const summary = await this.taskStore.getReadinessSummary(this.scope());
    for (const r of summary.repos) {
      if (r.failingChecks.length === 0) {
        yield [r.repo, r.level, undefined, undefined];
        continue;
      }
      for (const c of r.failingChecks) yield [r.repo, r.level, c.id, c.owner];
    }
  }

  /** Static readiness catalogue; identical for every account, so one cache entry. */
  async readinessCatalogue(_scope: Scope): Promise<ReadinessCatalogueRecord> {
    return this.cache.get(readKey({ kind: "readinessCatalogue" }), () =>
      this.taskStore.getReadinessCatalogue(),
    );
  }

  /**
   * The window's PR rows with the union of the detail fields (account split
   * and missed list). One cache key per window and scope, so the trend, repo
   * and account groupings and the missed list all reuse one paged read.
   */
  private async perfectPrRows(win: {
    from: string;
    to: string;
  }): Promise<PerfectPrDetailRecord[]> {
    return (await this.cache.get(
      readKey({
        kind: "qualityPrs",
        ...win,
        scope: repoKey(this.repoScope),
        account: this.account,
        extraFields: PERFECT_PR_ROW_FIELDS,
      }),
      () =>
        this.taskStore.listQualityPrs({
          ...win,
          repo: this.repoScope,
          accountId: this.account,
          extraFields: [...PERFECT_PR_ROW_FIELDS],
        }),
    )) as PerfectPrDetailRecord[];
  }

  /**
   * Perfect-PR figures from one windowed PR list read with the route's own
   * field list; no per-PR request. Aggregation lives in lib/perfect-pr.ts.
   */
  async perfectPr(
    scope: Scope,
    range: QueryDateRange,
    groupBy: PerfectPrGroupBy = "week",
    opts: PerfectPrOptions = {},
  ): Promise<PerfectPrMetrics> {
    const view = this.forView(scope.account, scope.repos);
    if (view !== this) return view.perfectPr(OWN_SCOPE, range, groupBy, opts);
    const win = resolveQueryRange(range, this.clock);
    const trendBy = groupBy === "day" ? "day" : "week";
    const splitBy =
      groupBy === "repo" || groupBy === "account" ? groupBy : null;
    const prs = await this.perfectPrRows(win);
    const aggOpts = {
      ...win,
      weekOf: trendBy === "day" ? dayBucket : weekBucket,
      groupBy: trendBy,
    } as const;
    return {
      from: win.from,
      to: win.to,
      ...aggregatePerfectPrs(prs, aggOpts),
      ...(splitBy ? { groups: groupPerfectPrs(prs, splitBy, aggOpts) } : {}),
      ...(opts.includeMissed
        ? missedPerfectPrs(prs, opts.limit ?? DEFAULT_MISSED_LIMIT)
        : {}),
      meta: { generatedAt: this.clock.now().toISOString() },
    };
  }

  /**
   * Edited-after-planning count for the window: one summary request. With
   * `planDocumentId`, the count is that plan's tasks only. A missing summary
   * (404) or a failed call resolves to null (unavailable), so the stage card
   * and a plan's row degrade without failing the whole route.
   */
  private async editedAfterPlanningCount(
    win: { from: string; to: string },
    repo: RepoScope | undefined,
    planDocumentId?: string,
  ): Promise<number | null> {
    // The store's summary takes one repo, so several repos are counted one
    // request each and summed; any unavailable one leaves the number null.
    const repos =
      typeof repo === "string" || repo === undefined ? [repo] : repo;
    const counts = await Promise.all(
      repos.map((r) =>
        this.editedAfterPlanningCountOne(win, r, planDocumentId),
      ),
    );
    if (counts.some((n) => n === null)) return null;
    return counts.reduce<number>((a, n) => a + (n ?? 0), 0);
  }

  private async editedAfterPlanningCountOne(
    win: { from: string; to: string },
    repo: string | undefined,
    planDocumentId?: string,
  ): Promise<number | null> {
    try {
      const summary = await this.cache.get(
        readKey({
          kind: "editedAfterPlanning",
          from: win.from,
          to: win.to,
          scope: repoKey(repo),
          account: this.account,
          planDocumentId,
        }),
        () =>
          this.taskStore.getEditedAfterPlanning({
            repo,
            planDocumentId,
            from: win.from,
            to: win.to,
            accountId: this.account,
          }),
      );
      return typeof summary.editedAfterPlanning === "number"
        ? summary.editedAfterPlanning
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Stage-by-stage numbers from list reads only: one paged read each of the
   * created-in-range dev tasks, the PRs and the windowed tasks (ship times),
   * plus one specs read and one edited-after-planning summary. No per-task and
   * no per-PR request.
   */
  async stages(scope: Scope, range: QueryDateRange): Promise<StageMetrics> {
    const view = this.forView(scope.account, scope.repos);
    if (view !== this) return view.stages(OWN_SCOPE, range);
    const win = resolveQueryRange(range, this.clock);
    const accountId = this.account;
    const repo = this.repoScope;
    const until = new Date(new Date(win.to).getTime() + 1).toISOString();
    const [
      plannedTasks,
      prs,
      shippedTasks,
      allSpecs,
      reviewPasses,
      checks,
      editedAfterPlanning,
    ] = await Promise.all([
      this.cache.get(
        readKey({
          kind: "stageTasks",
          ...win,
          scope: repoKey(repo),
          account: accountId,
        }),
        () => this.taskStore.listStageTasks({ ...win, repo, accountId }),
      ),
      this.cache.get(
        readKey({
          kind: "stagePrs",
          ...win,
          scope: repoKey(repo),
          account: accountId,
        }),
        () => this.taskStore.listStagePrs({ ...win, repo, accountId }),
      ),
      this.tasks(win),
      this.cache.get(readKey({ kind: "specs", scope: this.accountScope }), () =>
        this.taskStore.listSpecs(this.scope()),
      ),
      // A failed summary read leaves findings per review not available.
      this.reviewPassSummary(OWN_SCOPE, range).catch((err: unknown) => {
        console.warn("[metrics] stages: review pass summary unavailable", {
          event: "stages_review_pass_summary_read_failed",
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }),
      // One summary request for the window; a failure leaves the number not
      // available rather than failing the whole section. The summary has no
      // repo filter (account-wide only), so a repo-scoped provider skips it:
      // account-wide counts must not sit beside repo-scoped numbers.
      repo
        ? null
        : this.cache
            .get(
              readKey({
                kind: "verificationCheckSummary",
                since: win.from,
                until,
                account: accountId,
              }),
              () =>
                this.taskStore.getVerificationCheckSummary({
                  from: win.from,
                  to: until,
                  ...this.scope(),
                }),
            )
            .then((r) => r.checks)
            .catch((err: unknown) => {
              console.warn(
                "[metrics] stages: verification check summary unavailable",
                {
                  event: "stages_verification_summary_read_failed",
                  error: err instanceof Error ? err.message : String(err),
                },
              );
              return null;
            }),
      this.editedAfterPlanningCount(win, repo),
    ]);
    const specs = repo
      ? allSpecs.filter((s) => matchesRepo(s.repo, repo))
      : allSpecs;
    return {
      from: win.from,
      to: win.to,
      stages: computeStageNumbers({
        specs,
        plannedTasks,
        prs,
        shippedTasks,
        reviewPasses,
        verificationChecks: checks,
        from: win.from,
        to: win.to,
        editedAfterPlanning,
      }),
      meta: { generatedAt: this.clock.now().toISOString() },
    };
  }

  /**
   * Review-pass summary (metrics-quality-tab 5.6): the task store's
   * GET /review-passes/summary for `range`, narrowed to this provider's repo
   * and account. The resolved window ends at the last millisecond of the end
   * day; the store's `until` is exclusive, so it is sent one millisecond on.
   */
  async reviewPassSummary(
    scope: Scope,
    range: QueryDateRange,
  ): Promise<ReviewPassSummaryRecord> {
    const view = this.forView(scope.account, scope.repos);
    if (view !== this) return view.reviewPassSummary(OWN_SCOPE, range);
    const win = resolveQueryRange(range, this.clock);
    const until = new Date(new Date(win.to).getTime() + 1).toISOString();
    return this.cache.get(
      readKey({
        kind: "reviewPassSummary",
        since: win.from,
        until,
        scope: repoKey(this.repoScope),
        account: this.account,
      }),
      async () => {
        const scope = this.repoScope;
        const query = { since: win.from, until, ...this.scope() };
        if (typeof scope === "string" || scope === undefined) {
          return this.taskStore.getReviewPassSummary({ repo: scope, ...query });
        }
        // The store's summary takes one repo: one request per repo, merged by
        // summing each reviewer type's counts.
        const parts = await Promise.all(
          scope.map((repo) =>
            this.taskStore.getReviewPassSummary({ repo, ...query }),
          ),
        );
        return mergeReviewPassSummaries(parts);
      },
    );
  }

  /**
   * Blocked work: the task store's episode summary, the unnamed reason texts
   * counted over every page of the `unnamed` category's episodes, and the number of
   * tasks waiting on an earlier task. Shaping lives in lib/blocked-work.ts.
   */
  async blockedWork(
    scope: Scope,
    range: QueryDateRange,
    subjectKind?: BlockSubjectKind,
  ): Promise<BlockedWork> {
    const view = this.forView(scope.account, scope.repos);
    if (view !== this) {
      return view.blockedWork(OWN_SCOPE, range, subjectKind);
    }
    const win = resolveQueryRange(range, this.clock);
    return this.cache.get(
      readKey({
        kind: "blockedWork",
        ...win,
        scope: repoKey(this.repoScope),
        account: this.account,
        subjectKind,
      }),
      async () => {
        const narrow = { repo: this.repoScope, ...this.scope() };
        const query = {
          ...win,
          ...narrow,
          ...(subjectKind ? { subjectKind } : {}),
        };
        const unnamed = async () => {
          const counter = createReasonTextCounter();
          for await (const page of this.taskStore.listBlockEpisodePages({
            ...query,
            category: UNNAMED_CATEGORY,
          })) {
            for (const e of page) counter.add(e.reasonText);
          }
          return counter.top(TOP_UNNAMED_TEXTS);
        };
        const [summary, texts, waiting] = await Promise.all([
          this.taskStore.getBlockSummary(query),
          unnamed(),
          // Only tasks wait; a PR-records-only view has none.
          subjectKind === "pull_request"
            ? 0
            : this.taskStore.getWaitingOnDependencyCount(narrow),
        ]);
        return buildBlockedWork(summary, texts, waiting);
      },
    );
  }

  /**
   * Sibling usefulness (per repo and window): per-reviewer pass rows and the
   * advisory sibling findings of the window, two task-store reads, aggregated
   * by lib/sibling-usefulness.ts. Both reads are pass-level data; no text.
   */
  async siblingUsefulness(
    scope: Scope,
    range: QueryDateRange,
  ): Promise<SiblingUsefulnessMetrics> {
    const view = this.forView(scope.account, scope.repos);
    if (view !== this) return view.siblingUsefulness(OWN_SCOPE, range);
    const win = resolveQueryRange(range, this.clock);
    // The resolved window ends at the last millisecond of the end day; the
    // store's upper bound is exclusive, so it is sent one millisecond on.
    const until = new Date(new Date(win.to).getTime() + 1).toISOString();
    const query = {
      repo: this.repoScope,
      from: win.from,
      to: until,
      ...this.scope(),
    };
    const key = {
      from: win.from,
      to: until,
      scope: repoKey(this.repoScope),
      account: this.account,
    };
    const [rows, findings] = await Promise.all([
      this.cache.get(readKey({ kind: "siblingUsage", ...key }), () =>
        this.taskStore.listSiblingUsage(query),
      ),
      this.cache.get(readKey({ kind: "advisorySiblings", ...key }), () =>
        this.taskStore.listAdvisorySiblingFindings(query),
      ),
    ]);
    return {
      from: win.from,
      to: win.to,
      ...aggregateSiblingUsefulness(rows, findings),
      meta: { generatedAt: this.clock.now().toISOString() },
    };
  }

  /**
   * Adherence summary (metrics-quality-tab 5.8): the admin service's summary
   * for `range` and the account in scope, passed through. Failures propagate
   * (and are never cached) so the route can answer "not available".
   */
  async adherenceSummary(
    scope: Scope,
    range: QueryDateRange,
  ): Promise<AdherenceSummary> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.adherenceSummary(OWN_SCOPE, range);
    const win = resolveQueryRange(range, this.clock);
    return this.cache.get(
      readKey({
        kind: "adherenceSummary",
        from: win.from,
        to: win.to,
        scope: this.accountScope,
      }),
      () => this.admin.adherenceSummary({ ...win, ...this.scope() }),
    );
  }

  /**
   * The four admin adherence reads below pass the admin payload through for
   * the account in scope. A missing client method is a 501 AdminMetricsClientError;
   * failures propagate and are never cached.
   */
  async adherenceTrend(
    scope: Scope,
    range: QueryDateRange,
    opts: AdherenceReadFilters & { bucket?: "day" | "week" },
  ): Promise<AdherenceTrend> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.adherenceTrend(OWN_SCOPE, range, opts);
    const read = this.admin.adherenceTrend?.bind(this.admin);
    if (!read) throw new AdminMetricsClientError(501, "trend not available");
    const params = { ...resolveQueryRange(range, this.clock), ...opts };
    return this.cache.get(
      readKey({ kind: "adherenceTrend", ...params, scope: this.accountScope }),
      () => read({ ...params, ...this.scope() }),
    );
  }

  async adherenceCompare(
    scope: Scope,
    range: QueryDateRange,
    opts: AdherenceReadFilters & {
      baseline?: QueryDateRange;
      minRuns?: number;
    },
  ): Promise<AdherenceCompare> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.adherenceCompare(OWN_SCOPE, range, opts);
    const read = this.admin.adherenceCompare?.bind(this.admin);
    if (!read) throw new AdminMetricsClientError(501, "compare not available");
    const { baseline, ...rest } = opts;
    const base = baseline && resolveQueryRange(baseline, this.clock);
    const params = {
      ...resolveQueryRange(range, this.clock),
      ...rest,
      baselineFrom: base?.from,
      baselineTo: base?.to,
    };
    return this.cache.get(
      readKey({
        kind: "adherenceCompare",
        ...params,
        scope: this.accountScope,
      }),
      () => read({ ...params, ...this.scope() }),
    );
  }

  async adherenceSkipped(
    scope: Scope,
    range: QueryDateRange,
    opts: AdherenceReadFilters & { limit?: number; offset?: number },
  ): Promise<AdherenceSkipped> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.adherenceSkipped(OWN_SCOPE, range, opts);
    const read = this.admin.adherenceSkippedSteps?.bind(this.admin);
    if (!read) throw new AdminMetricsClientError(501, "skipped not available");
    const params = { ...resolveQueryRange(range, this.clock), ...opts };
    return this.cache.get(
      readKey({
        kind: "adherenceSkipped",
        ...params,
        scope: this.accountScope,
      }),
      () => read({ ...params, ...this.scope() }),
    );
  }

  async adherenceItemRuns(
    scope: Scope,
    range: QueryDateRange | undefined,
    opts: { itemId: string; command?: string },
  ): Promise<AdherenceItemRuns> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.adherenceItemRuns(OWN_SCOPE, range, opts);
    const read = this.admin.adherenceItemRuns?.bind(this.admin);
    if (!read) throw new AdminMetricsClientError(501, "runs not available");
    const params = {
      ...(range ? resolveQueryRange(range, this.clock) : {}),
      ...opts,
    };
    return this.cache.get(
      readKey({
        kind: "adherenceItemRuns",
        ...params,
        scope: this.accountScope,
      }),
      () => read({ ...params, ...this.scope() }),
    );
  }

  /**
   * Runs, cost, tokens and duration by command, agent and day: the admin
   * service's run summary for `range` and the account in scope, passed
   * through. Failures propagate (and are never cached).
   */
  async runsSummary(scope: Scope, range: QueryDateRange): Promise<RunsSummary> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.runsSummary(OWN_SCOPE, range);
    const runsSummary = this.admin.runsSummary?.bind(this.admin);
    if (!runsSummary) {
      throw new AdminMetricsClientError(501, "run summary not available");
    }
    const win = resolveQueryRange(range, this.clock);
    return this.cache.get(
      readKey({
        kind: "runsSummary",
        from: win.from,
        to: win.to,
        scope: this.accountScope,
      }),
      () => runsSummary({ ...win, ...this.scope() }),
    );
  }

  /**
   * Back to the plan (metrics-quality-tab-5.10): tasks in range grouped by
   * planned complexity and model, and plans with ten or more tasks. Tasks are
   * read with the plan route's own field list, PRs with only their verdict
   * fields (no window: a task can sit on an old PR), and plan documents in one
   * unpaged read. The grouping lives in plan-grouping.ts.
   */
  async backToThePlan(
    scope: Scope,
    range: QueryDateRange,
  ): Promise<BackToThePlan> {
    const view = this.forView(scope.account, scope.repos);
    if (view !== this) return view.backToThePlan(OWN_SCOPE, range);
    const win = resolveQueryRange(range, this.clock);
    const [tasks, prs, documents] = await Promise.all([
      this.cache.get(
        readKey({
          kind: "planTasks",
          from: win.from,
          to: win.to,
          scope: repoKey(this.repoScope),
          account: this.account,
        }),
        () =>
          this.taskStore.listPlanTasks({
            ...win,
            repo: this.repoScope,
            ...this.scope(),
          }),
      ),
      this.cache.get(
        readKey({ kind: "verdictPrs", scope: this.accountScope }),
        () => this.taskStore.listVerdictPrs(this.scope()),
      ),
      this.cache.get(
        readKey({ kind: "planDocuments", scope: this.accountScope }),
        () => this.taskStore.listPlanDocuments(this.scope()),
      ),
    ]);
    const index = verdictIndex(prs);
    const entryPoints = taskEntryPoints(tasks);
    // One summary request per listed plan, in parallel (plans are few). A
    // plan whose request fails keeps a null share; the others still show.
    const plans = listPlans(tasks, documents, index);
    const shares = await Promise.all(
      plans.map((p) =>
        this.editedAfterPlanningCount(
          win,
          this.repoScope,
          p.planDocumentId,
        ).then((edited) =>
          edited === null ? null : { edited, tasks: p.tasks },
        ),
      ),
    );
    return {
      from: win.from,
      to: win.to,
      byComplexity: groupOutcomes(tasks, index, (t) =>
        t.complexity == null ? null : String(t.complexity),
      ),
      byEntryPoint: groupOutcomes(
        tasks,
        index,
        (t) => entryPoints.get(t) ?? "unknown",
      ),
      byModel: groupOutcomes(tasks, index, (t) => t.model ?? null),
      plans: plans.map((p, i) => ({ ...p, editedAfterPlanning: shares[i] })),
      meta: {
        generatedAt: this.clock.now().toISOString(),
        accountId: this.account ?? null,
      },
    };
  }

  async systemCrons(
    scope: Scope,
    range: QueryDateRange,
  ): Promise<SystemCronMetrics> {
    const view = this.forAccount(scope.account);
    if (view !== this) return view.systemCrons(OWN_SCOPE, range);
    return this.systemCronsFor(resolveQueryRange(range, this.clock));
  }

  /** The system-crons table for a resolved window, in this provider's scope. */
  private async systemCronsFor(win: {
    from: string;
    to: string;
  }): Promise<SystemCronMetrics> {
    const now = this.clock.now();
    const nowMs = now.getTime();

    const [listed, prs] = await Promise.all([
      this.cache.get(
        readKey({ kind: "systemCrons", scope: this.accountScope }),
        () => this.taskStore.listSystemCrons(this.scope()),
      ),
      this.prsUpdatedSince(win.from),
    ]);
    // SCPA-4.1: crons are per account, so an all-accounts listing repeats an
    // id once per account. Each (accountId, id) is its own row, and its tasks
    // are read and matched by (accountId, originRef), never by id alone.
    const defs = perAccountCronDefs(listed);
    const prByKey = new Map<string, PrRecord>();
    for (const p of prs) prByKey.set(`${p.repo}#${p.prNumber}`, p);
    const prFor = (t: TaskRecord) =>
      t.repo && t.pr != null ? prByKey.get(`${t.repo}#${t.pr}`) : undefined;

    // One cache entry for the whole fan-out (one listCronTasks per account +
    // cron), so a fleet with many crons doesn't crowd the window reads out of
    // the bounded cache.
    const cronKeys = defs.map((d) => cronBucketKey(d.accountId, d.id));
    const cronTasks = await this.cache.get(
      readKey({
        kind: "cronTasks",
        cronKeys,
        createdFrom: win.from,
        createdTo: win.to,
        scope: this.accountScope,
      }),
      () =>
        Promise.all(
          defs.map((def) =>
            this.taskStore.listCronTasks({
              accountId: def.accountId,
              originRef: def.id,
              createdFrom: win.from,
              createdTo: win.to,
            }),
          ),
        ),
    );
    // Defensive: a task carrying another account's id never counts here, even
    // if the store returned it for this (account, originRef) read.
    const perCron = defs.map((def, i) => ({
      def,
      tasks: cronTasks[i].filter((t) => {
        // Unprojected cron reads carry accountId even though TaskRecord's
        // projected field list omits it.
        const owner = (t as { accountId?: string }).accountId;
        return !owner || owner === def.accountId;
      }),
    }));

    const repos = new Set<string>();
    const crons: SystemCronMetricsRow[] = perCron.map(({ def, tasks }) => {
      const base: DrillDownFilter = {
        originKind: "cron",
        originRef: def.id,
        accountId: def.accountId,
        createdFrom: win.from,
        createdTo: win.to,
      };
      const counted = (
        count: number,
        extra: DrillDownFilter = {},
      ): FilteredCount => ({ count, filter: { ...base, ...extra } });

      for (const t of tasks) if (t.repo) repos.add(t.repo);
      const own = tasks.filter((t) => t.source === "system-cron");
      const followOn = tasks.filter((t) => t.source !== "system-cron");

      const bucketCounts = Object.fromEntries(
        CRON_BUCKETS.map((b) => [b, 0]),
      ) as Record<CronBucket, number>;
      const slots = new Set<string>();
      for (const t of own) {
        bucketCounts[classifyCronTask(t, prFor(t), nowMs)]++;
        const slot = slotOf(t.id, def.id);
        if (slot) slots.add(slot);
      }
      // Buckets are derived, so their drill-down is the cron's own-task list
      // plus the bucket name (the rule, not a stored column).
      const bucket = (b: CronBucket): FilteredCount =>
        counted(bucketCounts[b], {
          source: "system-cron",
          bucket: b,
          ...(b === "failed" ? { status: "cancelled" } : {}),
        });

      return {
        id: def.id,
        accountId: def.accountId,
        name: def.name,
        enabled: def.enabled,
        schedule: def.schedule,
        fires: counted(slots.size, { source: "system-cron" }),
        tasksCreated: counted(own.length, { source: "system-cron" }),
        buckets: {
          shipped: bucket("shipped"),
          inFlight: bucket("inFlight"),
          stuck: bucket("stuck"),
          failed: bucket("failed"),
          noOp: bucket("noOp"),
          pending: bucket("pending"),
        },
        followOn: {
          created: counted(followOn.length, { sourceNot: "system-cron" }),
          shipped: counted(
            followOn.filter((t) => isShipped(t, prFor(t))).length,
            { sourceNot: "system-cron", bucket: "shipped" },
          ),
        },
      };
    });

    const accounts = new Set(listed.map((d) => d.accountId));
    return {
      from: win.from,
      to: win.to,
      crons,
      meta: {
        generatedAt: now.toISOString(),
        repoCount: repos.size,
        accountId: accounts.size === 1 ? [...accounts][0] : null,
      },
    };
  }

  // ─ Task-store reads ─
  //
  // Every task-store read goes through a single-flight, TTL-bounded
  // CoalescingCache: nearly every MetricQuery kind calls tasks(win) and/or
  // prs(win) independently, so one dashboard load would otherwise fan out many
  // identical reads against the same window. Keys come from
  // task-store-reads.ts and name the query shape, window and repo scope, so
  // different windows, filters or scopes (the public provider's repo, or the
  // account-wide reads) never share an entry; each provider instance also owns
  // its own cache. A narrower windowed read (e.g. merged PRs only) is derived
  // from the same window's unfiltered read once isSupersetRead() confirms
  // that read's server filter covers it.

  private windowedRead(
    resource: WindowedRead["resource"],
    win: { from: string; to: string },
    filter: ReadFilter = {},
  ): WindowedRead {
    return {
      resource,
      window: { from: win.from, to: win.to },
      repo: this.repoScope ?? null,
      account: this.account ?? null,
      filter,
    };
  }

  /** Fetches `read` from the task store, sharing any cached/in-flight copy. */
  private fetchWindowed(
    read: WindowedRead,
  ): Promise<TaskRecord[] | PrRecord[]> {
    const params = {
      ...read.window,
      ...read.filter,
      repo: read.repo ?? undefined,
      accountId: read.account ?? undefined,
    };
    return this.cache.get<TaskRecord[] | PrRecord[]>(
      windowedReadKey(read),
      () =>
        read.resource === "tasks"
          ? this.taskStore.listTasks(params)
          : this.taskStore.listPrs(params),
    );
  }

  /**
   * Answers `read` from its window's unfiltered read when that read is a
   * proven superset; otherwise issues `read` under its own key.
   */
  private async readWindowed<T extends TaskRecord | PrRecord>(
    read: WindowedRead,
  ): Promise<T[]> {
    const base = { ...read, filter: {} };
    if (
      windowedReadKey(base) !== windowedReadKey(read) &&
      isSupersetRead(base, read)
    ) {
      return deriveSubset((await this.fetchWindowed(base)) as T[], read);
    }
    return (await this.fetchWindowed(read)) as T[];
  }

  private tasks(win: { from: string; to: string }): Promise<TaskRecord[]> {
    return this.readWindowed<TaskRecord>(this.windowedRead("tasks", win));
  }

  private prs(
    win: { from: string; to: string },
    filter: ReadFilter = {},
  ): Promise<PrRecord[]> {
    return this.readWindowed<PrRecord>(this.windowedRead("prs", win, filter));
  }

  /**
   * Raw GET /prs?updatedSince= read (no repo scope, no client windowing),
   * shared by systemCrons() and the summary's zero-PR diagnostic.
   */
  private prsUpdatedSince(since: string): Promise<PrRecord[]> {
    return this.cache.get(
      readKey({ kind: "prsUpdatedSince", since, scope: this.accountScope }),
      () => this.taskStore.listPrsUpdatedSince(since, this.scope()),
    );
  }

  // ─ Summary ─

  private async summary(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [tasks, prs] = await Promise.all([this.tasks(win), this.prs(win)]);
    const operations = await this.operationsFields(win, tasks, prs);
    const completed = tasks.filter(isCompleted);
    const blocked = tasks.filter((t) => t.status === BLOCKED_STATUS);

    if (completed.length > 0 && prs.length === 0) {
      await this.warnZeroPrs(win, tasks.length, completed.length, prs.length);
    }

    // CI gates: completed tasks that recorded a ciFixAttempts value.
    const ciTasks = completed.filter((t) => num(t.ciFixAttempts) !== null);
    const ciFirst = ciTasks.filter((t) => num(t.ciFixAttempts) === 0).length;

    const complexityCount = (n: number) =>
      completed.filter((t) => num(t.complexity) === n).length;

    const [cleanReviewTotal, cleanReviewClean] = cleanFirstReviewCounts(prs);

    // Shipwright-authored PRs merged in the period (POM-1.1/1.2/4.1 origin
    // tracking) — same origin/state predicate mergedPrsByRepo uses, just
    // collapsed to a single total instead of a repo × origin breakdown.
    const shipwrightPrsMerged = prs.filter(
      (p) => p.state === "merged" && p.origin === "shipwright",
    ).length;

    const simplifyTotals = simplifyCategoryTotals(completed);

    const columns = [
      "tasks_completed",
      "tasks_blocked",
      "avg_cycle_time_hours",
      "avg_estimated_hours",
      "ci_gates_total",
      "ci_first_pass",
      "avg_fix_attempts",
      "simplify_total",
      "simplify_total_fixes",
      "simplify_total_dry",
      "simplify_total_dead_code",
      "simplify_total_naming",
      "simplify_total_complexity",
      "simplify_total_consistency",
      "clean_first_review_total",
      "clean_first_review_clean",
      "shipwright_prs_merged",
      "complexity_1",
      "complexity_2",
      "complexity_3",
      "complexity_4",
      "complexity_5",
      ...OPERATIONS_COLUMNS,
    ];

    const row = [
      completed.length,
      blocked.length,
      avgPositiveCycleHours(completed), // shared cycle-time function
      avg(completed.map((t) => num(t.hours))), // estimated hours
      ciTasks.length,
      ciFirst,
      avg(ciTasks.map((t) => num(t.ciFixAttempts))),
      completed.filter((t) => num(t.simplifyTotal) !== null).length, // simplify_total = tasks with a simplify pass
      simplifyTotals.total, // simplify_total_fixes = sum of the categories
      simplifyTotals.dry,
      simplifyTotals.deadCode,
      simplifyTotals.naming,
      simplifyTotals.complexity,
      simplifyTotals.consistency,
      cleanReviewTotal,
      cleanReviewClean,
      shipwrightPrsMerged,
      complexityCount(1),
      complexityCount(2),
      complexityCount(3),
      complexityCount(4),
      complexityCount(5),
      ...operations,
    ];

    return table(columns, [row]);
  }

  /**
   * Operations headline values (metrics-operations-tab-5.1), in
   * OPERATIONS_COLUMNS order. Everything is read in this provider's account
   * scope; the public (repo-scoped) provider leaves the two fleet-wide reads
   * (cron table, sessions list) null because neither can be narrowed to a repo.
   * A failing optional read degrades its own fields to null, never the summary.
   */
  private async operationsFields(
    win: { from: string; to: string },
    tasks: TaskRecord[],
    prs: PrRecord[],
  ): Promise<unknown[]> {
    const merged = prs.filter((p) => p.state === "merged");

    // Last 7 days, independent of the selected range (shares the read when the
    // range is itself 7d).
    const week = resolveQueryRange("7d", this.clock);
    const weekPrs = await this.prs(week);
    const shipwright7d = weekPrs.filter(
      (p) => p.state === "merged" && p.origin === "shipwright",
    ).length;

    // Merge-to-deployed: only tasks carrying both timestamps.
    const lags: number[] = [];
    for (const t of tasks) {
      if (!t.mergedAt || !t.deployedAt) continue;
      const ms = Date.parse(t.deployedAt) - Date.parse(t.mergedAt);
      if (!Number.isNaN(ms)) lags.push(ms / (1000 * 60 * 60));
    }
    const mergeToDeployed = lags.length
      ? lags.reduce((a, b) => a + b, 0) / lags.length
      : null;

    const optional = async <T>(
      what: string,
      read: () => Promise<T>,
    ): Promise<T | null> => {
      try {
        return await read();
      } catch (err) {
        console.warn("[metrics] summary: %s unavailable", what, {
          event: "summary_operations_read_failed",
          what,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    };

    const fleetWide = this.repoScope === undefined;
    const [crons, waiting, coverage] = await Promise.all([
      fleetWide
        ? optional("system crons", () => this.systemCronsFor(win))
        : null,
      fleetWide
        ? optional("waiting sessions", () =>
            this.cache.get(
              readKey({ kind: "sessionsWaiting", scope: this.accountScope }),
              () => this.taskStore.listWaitingSessions(this.scope()),
            ),
          )
        : null,
      optional("coverage snapshots", () =>
        this.cache.get(
          readKey({
            kind: "coverageLatest",
            scope: repoKey(this.repoScope),
            account: this.account,
          }),
          () =>
            this.taskStore.listLatestCoverage({
              repo: this.repoScope,
              ...this.scope(),
            }),
        ),
      ),
    ]);

    let noCoverage: string[] | null = null;
    if (coverage) {
      const covered = new Set(coverage.map((c) => c.repo));
      noCoverage = [
        ...new Set(merged.map((p) => p.repo).filter((r): r is string => !!r)),
      ]
        .filter((r) => !covered.has(r))
        .sort();
    }

    return [
      merged.length,
      shipwright7d,
      crons ? sum(crons.crons.map((c) => c.tasksCreated.count)) : null,
      crons ? sum(crons.crons.map((c) => c.buckets.shipped.count)) : null,
      mergeToDeployed,
      lags.length,
      waiting ? sum(waiting.map((w) => w.waitingTasks.length)) : null,
      noCoverage,
    ];
  }

  /**
   * Structured diagnostic (STB-1.1): the window has completed tasks but the
   * PR read came back empty — the usual cause is a task-store token that is
   * scoped such that GET /prs returns nothing, which renders the clean-first-review KPI
   * as "--%". `prsPreWindow` is the raw updatedSince pre-filter count (before
   * client-side repo/window filtering); `prsPostWindow` is what summary() saw.
   * Logs only counts and the window — never tokens or URLs. Best-effort: a
   * failure of the extra read must not break the summary.
   */
  private async warnZeroPrs(
    win: { from: string; to: string },
    tasksTotal: number,
    tasksCompleted: number,
    prsPostWindow: number,
  ): Promise<void> {
    let prsPreWindow: number | null = null;
    try {
      prsPreWindow = (await this.prsUpdatedSince(win.from)).length;
    } catch {
      // diagnostic only
    }
    console.warn("[metrics] summary: completed tasks in window but zero PRs", {
      event: "summary_zero_prs_with_tasks",
      window: { from: win.from, to: win.to },
      repo: this.repoScope ?? null,
      tasks: tasksCompleted,
      tasksTotal,
      prsPreWindow,
      prsPostWindow,
    });
  }

  // ─ Trends ─

  private async trends(
    win: { from: string; to: string },
    groupBy: TrendsGroupBy,
  ): Promise<MetricTable> {
    const bucketOf =
      groupBy === "hour"
        ? hourBucket
        : groupBy === "week"
          ? weekBucket
          : dayBucket;
    const [tasks, prs] = await Promise.all([this.tasks(win), this.prs(win)]);
    const completed = tasks.filter(isCompleted);

    // Bucket every row once: the bucket fn formats a timezone date per call, so
    // re-bucketing all rows for each period is O(periods x rows) and takes
    // minutes on a 90-day window.
    const completedByDay = new Map<string, TaskRecord[]>();
    const startedByDay = new Map<string, TaskRecord[]>();
    const blockedByDay = new Map<string, TaskRecord[]>();
    const prsByDay = new Map<string, PrRecord[]>();
    const push = <T>(m: Map<string, T[]>, k: string, v: T) => {
      const arr = m.get(k);
      if (arr) arr.push(v);
      else m.set(k, [v]);
    };
    for (const t of completed) {
      const ts = completionTs(t);
      if (ts) push(completedByDay, bucketOf(ts), t);
    }
    for (const t of tasks) {
      if (!t.startedAt) continue;
      const day = bucketOf(t.startedAt);
      push(startedByDay, day, t);
      if (t.status === BLOCKED_STATUS) push(blockedByDay, day, t);
    }
    for (const p of prs) {
      const ts = p.mergedAt ?? p.createdAt;
      if (ts) push(prsByDay, bucketOf(ts), p);
    }
    const periods = new Set<string>([
      ...completedByDay.keys(),
      ...startedByDay.keys(),
      ...prsByDay.keys(),
    ]);

    const columns = [
      "period",
      "tasks_completed",
      "ci_gates",
      "ci_first_pass",
      "ci_first_pass_count",
      "simplify_passes",
      "simplify_fixes",
      "tasks_blocked",
      "clean_first_review_total",
      "tasks_started",
      "clean_first_review_clean",
      "avg_estimated_hours",
      "avg_fix_attempts",
      "avg_cycle_time_hours",
      "shipwright_prs_merged",
      "simplify_total_dry",
      "simplify_total_dead_code",
      "simplify_total_naming",
      "simplify_total_complexity",
      "simplify_total_consistency",
    ];

    const completedOn = (p: string) => completedByDay.get(p) ?? [];
    const startedOn = (p: string) => startedByDay.get(p) ?? [];
    const blockedOn = (p: string) => blockedByDay.get(p) ?? [];
    const prsOn = (p: string) => prsByDay.get(p) ?? [];

    const rows = [...periods].sort().map((p) => {
      const c = completedOn(p);
      const ciTasks = c.filter((t) => num(t.ciFixAttempts) !== null);
      const ciFirst = ciTasks.filter((t) => num(t.ciFixAttempts) === 0).length;
      const dayPrs = prsOn(p);

      const simplifyTotals = simplifyCategoryTotals(c);

      // Shipwright-authored PRs merged in this period — bucketed the same
      // way clean_first_review is (over dayPrs, keyed by mergedAt ?? createdAt).
      const [cleanTotalInPeriod, cleanInPeriod] =
        cleanFirstReviewCounts(dayPrs);
      const shipwrightPrsMergedInPeriod = dayPrs.filter(
        (pr) => pr.state === "merged" && pr.origin === "shipwright",
      ).length;

      return [
        p,
        c.length,
        ciTasks.length,
        ciFirst, // ci_first_pass (count of first-pass)
        ciFirst, // ci_first_pass_count
        c.filter((t) => num(t.simplifyTotal) !== null).length,
        simplifyTotals.total,
        blockedOn(p).length,
        cleanTotalInPeriod,
        startedOn(p).length,
        cleanInPeriod,
        avg(c.map((t) => num(t.hours))),
        avg(ciTasks.map((t) => num(t.ciFixAttempts))),
        avgPositiveCycleHours(c),
        shipwrightPrsMergedInPeriod,
        simplifyTotals.dry,
        simplifyTotals.deadCode,
        simplifyTotals.naming,
        simplifyTotals.complexity,
        simplifyTotals.consistency,
      ];
    });

    return table(columns, rows);
  }

  // ─ Features ─

  private groupTasksByPrefix(tasks: TaskRecord[]): Map<string, TaskRecord[]> {
    const map = new Map<string, TaskRecord[]>();
    for (const t of tasks) {
      const p = featurePrefix(t.id);
      if (!p) continue;
      const arr = map.get(p) ?? [];
      arr.push(t);
      map.set(p, arr);
    }
    return map;
  }

  private async featuresTasks(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [tasks, prs] = await Promise.all([this.tasks(win), this.prs(win)]);
    const groups = this.groupTasksByPrefix(tasks.filter(isCompleted));
    // Join each feature's tasks to their PRs by repo#number, then apply the
    // same clean-first-review rule the summary panel uses.
    const prByKey = new Map<string, PrRecord>();
    for (const p of prs) {
      if (p.repo && p.prNumber != null) {
        prByKey.set(`${p.repo}#${p.prNumber}`, p);
      }
    }
    const featurePrs = (group: TaskRecord[]): PrRecord[] => {
      const seen = new Set<PrRecord>();
      for (const t of group) {
        const p =
          t.repo && t.pr != null ? prByKey.get(`${t.repo}#${t.pr}`) : undefined;
        if (p) seen.add(p);
      }
      return [...seen];
    };
    const columns = [
      "feature_prefix",
      "tasks_completed",
      "avg_actual_h",
      "avg_estimated_h",
      "clean_first_review_total",
      "clean_first_review_clean",
    ];
    const rows = [...groups.entries()]
      .map(([prefix, group]) => {
        const [cfrTotal, cfrClean] = cleanFirstReviewCounts(featurePrs(group));
        return [
          prefix,
          group.length,
          avgPositiveCycleHours(group),
          avg(group.map((t) => num(t.hours))),
          cfrTotal,
          cfrClean,
        ];
      })
      .sort((a, b) => Number(b[1]) - Number(a[1]));
    return table(columns, rows);
  }

  private async featuresCi(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const tasks = await this.tasks(win);
    const ciTasks = tasks
      .filter(isCompleted)
      .filter((t) => num(t.ciFixAttempts) !== null);
    const groups = this.groupTasksByPrefix(ciTasks);
    const columns = ["feature_prefix", "ci_total", "ci_first_pass"];
    const rows = [...groups.entries()].map(([prefix, group]) => [
      prefix,
      group.length,
      group.filter((t) => num(t.ciFixAttempts) === 0).length,
    ]);
    return table(columns, rows);
  }

  /**
   * Coverage (CVT-3.1) — the newest snapshot per repo plus a
   * history over the requested range. Emits a flat table with a `kind`
   * discriminator ("repo" | "trend"); api.ts splits it into repos[]/trend[].
   *
   * `deltaVsPrevious` is linesPct minus the previous snapshot's linesPct
   * (rounded to 2dp; null when the repo has only one snapshot). `stale` is
   * true when the latest `measuredAt` is more than COVERAGE_STALE_DAYS old by
   * the injected clock.
   */
  private async coverage(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const nowMs = this.clock.now().getTime();
    const toMs = new Date(win.to).getTime();
    const scope = repoKey(this.repoScope);
    const [latest, rawHistory] = await Promise.all([
      this.cache.get(
        readKey({ kind: "coverageLatest", scope, account: this.account }),
        () =>
          this.taskStore.listLatestCoverage({
            repo: this.repoScope,
            ...this.scope(),
          }),
      ),
      this.cache.get(
        readKey({
          kind: "coverageHistory",
          since: win.from,
          scope,
          account: this.account,
        }),
        () =>
          this.taskStore.listCoverageHistory({
            repo: this.repoScope,
            since: win.from,
            ...this.scope(),
          }),
      ),
    ]);
    // The client only supports a lower bound; enforce the upper bound here.
    const history = rawHistory.filter(
      (h) => new Date(h.measuredAt).getTime() <= toMs,
    );

    // A repo can have a snapshot in more than one account; with all accounts
    // selected it is one row, the newest snapshot.
    const newestByRepo = new Map<string, (typeof latest)[number]>();
    for (const l of latest) {
      const cur = newestByRepo.get(l.repo);
      if (!cur || l.measuredAt > cur.measuredAt) newestByRepo.set(l.repo, l);
    }
    const snaps = [...newestByRepo.values()].sort((a, b) =>
      a.repo.localeCompare(b.repo),
    );
    // Two newest are enough to find the snapshot before `snap` (history is
    // newest first and may include `snap` itself). One cache entry covers the
    // per-repo fan-out so it can't crowd the window reads out of the cache.
    const repos = snaps.map((s) => s.repo);
    const recentByRepo = await this.cache.get(
      readKey({
        kind: "coverageRecent",
        repos,
        limit: 2,
        scope,
        account: this.account,
      }),
      () =>
        Promise.all(
          repos.map((repo) =>
            this.taskStore.listCoverageHistory({
              repo,
              // Unfiltered, so a fan-out of 2 may hold only foreign rows;
              // widen to 20 so a same-account baseline is still found.
              limit: this.account ? 2 : 20,
              ...this.scope(),
            }),
          ),
        ),
    );

    // Per-repo baselines are fetched without an account filter. When the rows
    // carry `accountId` (the live store may omit it), compare only against
    // snapshots from the latest row's account so the delta never spans
    // accounts; without it the baseline can be another account's snapshot
    // (known limitation of the store's coverage record shape).
    const accountOf = (r: object) => (r as { accountId?: string }).accountId;
    const rows: unknown[][] = [];
    for (const [i, snap] of snaps.entries()) {
      const snapAccount = accountOf(snap);
      const recent = recentByRepo[i];
      const previous = recent.find(
        (s) =>
          s.commitSha !== snap.commitSha &&
          (snapAccount === undefined ||
            accountOf(s) === undefined ||
            accountOf(s) === snapAccount),
      );
      const delta = previous
        ? Math.round((snap.linesPct - previous.linesPct) * 100) / 100
        : null;
      const stale =
        nowMs - new Date(snap.measuredAt).getTime() >
        COVERAGE_STALE_DAYS * DAY_MS;
      rows.push([
        "repo",
        snap.repo,
        snap.commitSha,
        snap.measuredAt,
        snap.linesPct,
        snap.branchesPct ?? null,
        snap.functionsPct ?? null,
        delta,
        stale,
      ]);
    }

    for (const h of [...history].sort((a, b) =>
      a.measuredAt === b.measuredAt
        ? a.repo.localeCompare(b.repo)
        : a.measuredAt.localeCompare(b.measuredAt),
    )) {
      rows.push([
        "trend",
        h.repo,
        h.commitSha,
        h.measuredAt,
        h.linesPct,
        null,
        null,
        null,
        null,
      ]);
    }

    return {
      columns: [
        "kind",
        "repo",
        "commitSha",
        "measuredAt",
        "linesPct",
        "branchesPct",
        "functionsPct",
        "deltaVsPrevious",
        "stale",
      ],
      results: rows,
      types: [],
    };
  }

  /**
   * Merged PRs grouped by repo × origin × time bucket (POM-2.1), plus
   * commits-per-PR sums for the same grouping (CPP-1.3). Reads the window's PRs
   * narrowed to state:"merged" (derived from the cached unfiltered window
   * read — the same rows the server-side state filter returns) and buckets
   * each row's mergedAt into a day or week period. A null/unrecognized origin
   * normalizes to "unknown"; a row missing both repo and mergedAt is skipped
   * (shouldn't happen for a real merged-state row, but keeps the grouping
   * crash-proof against partial fixtures).
   *
   * Commit-count qualification (CPP-1.3): a row contributes to
   * commitSum/qualifyingCount/*Sum only when `origin === "shipwright"` AND
   * `commitCount` is non-null — the same gate the /metrics/merged-prs
   * response-shape docs describe. A qualifying row's own null breakdown
   * field (e.g. `commitsDocsRefresh: null`) contributes 0 to that field's
   * sum — commitCount being non-null is what gates qualification, not each
   * breakdown field individually.
   *
   * Emits the finest grain (repo, origin, period, count, plus the commit
   * sums) — api.ts's handler aggregates this into the repos[]/trend[]
   * response shape, mirroring how every other query kind here returns a flat
   * MetricTable for the handler to reshape.
   */
  private async mergedPrsByRepo(
    win: { from: string; to: string },
    groupBy: "day" | "week",
  ): Promise<MetricTable> {
    const prs = await this.prs(win, { state: "merged" });

    const bucket = groupBy === "week" ? weekBucket : dayBucket;

    type Agg = {
      count: number;
      commitSum: number;
      qualifyingCount: number;
      docsRefreshSum: number;
      reviewPatchSum: number;
      ciFixSum: number;
      implementationSum: number;
    };
    const aggs = new Map<string, Agg>();
    for (const p of prs) {
      if (!p.repo || !p.mergedAt) continue;
      const origin = normalizeOrigin(p.origin);
      const key = [p.repo, origin, bucket(p.mergedAt)].join("\0");
      const agg = aggs.get(key) ?? {
        count: 0,
        commitSum: 0,
        qualifyingCount: 0,
        docsRefreshSum: 0,
        reviewPatchSum: 0,
        ciFixSum: 0,
        implementationSum: 0,
      };
      agg.count += 1;
      if (origin === "shipwright" && p.commitCount != null) {
        agg.qualifyingCount += 1;
        agg.commitSum += p.commitCount;
        agg.docsRefreshSum += p.commitsDocsRefresh ?? 0;
        agg.reviewPatchSum += p.commitsReviewPatch ?? 0;
        agg.ciFixSum += p.commitsCiFix ?? 0;
        agg.implementationSum += p.commitsImplementation ?? 0;
      }
      aggs.set(key, agg);
    }

    const columns = [
      "repo",
      "origin",
      "period",
      "count",
      "commitSum",
      "qualifyingCount",
      "docsRefreshSum",
      "reviewPatchSum",
      "ciFixSum",
      "implementationSum",
    ];
    const rows = [...aggs.entries()].map(([key, agg]) => [
      ...key.split("\0"),
      agg.count,
      agg.commitSum,
      agg.qualifyingCount,
      agg.docsRefreshSum,
      agg.reviewPatchSum,
      agg.ciFixSum,
      agg.implementationSum,
    ]);
    return table(columns, rows);
  }

  /**
   * prOutcomes (PAU-1.8) — read-only PR outcome aggregates per context
   * fingerprint, derived from existing PullRequest fields. Each fingerprint's
   * window is [min firstSeen, max lastSeen] across its admin baselines rows;
   * every PR anchored (mergedAt ?? createdAt) in that window is aggregated.
   * A time-window correlation, not per-PR attribution.
   *
   * Columns: context_fingerprint, window_from, window_to, prs, merged,
   * approved, posted, other, avg_review_cycles, avg_patch_cycles,
   * median_time_to_merge_ms.
   */
  private async prOutcomes(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const columns = [
      "context_fingerprint",
      "window_from",
      "window_to",
      "prs",
      "merged",
      "approved",
      "posted",
      "other",
      "avg_review_cycles",
      "avg_patch_cycles",
      "median_time_to_merge_ms",
    ];
    const cronStats = await this.safeCronStats(win);

    const windows = new Map<string, { from: string; to: string }>();
    for (const b of cronStats.baselines ?? []) {
      if (!b.contextFingerprint) continue;
      const w = windows.get(b.contextFingerprint);
      if (!w) {
        windows.set(b.contextFingerprint, {
          from: b.firstSeen,
          to: b.lastSeen,
        });
        continue;
      }
      if (b.firstSeen < w.from) w.from = b.firstSeen;
      if (b.lastSeen > w.to) w.to = b.lastSeen;
    }
    if (windows.size === 0) return table(columns, []);

    const all = [...windows.values()];
    const prs = await this.prs({
      from: all.reduce((m, w) => (w.from < m ? w.from : m), all[0].from),
      to: all.reduce((m, w) => (w.to > m ? w.to : m), all[0].to),
    });

    const avg = (xs: number[]) =>
      xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
    const median = (xs: number[]) => {
      if (xs.length === 0) return null;
      const s = [...xs].sort((a, b) => a - b);
      const mid = s.length >> 1;
      return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    };

    const rows = [...windows].map(([fingerprint, w]) => {
      const inWin = prs.filter((p) => inWindow(prAnchor(p), w));
      const timesToMerge = inWin.flatMap((p) => {
        const opened = prOpenedAt(p);
        if (!p.mergedAt || !opened) return [];
        const ms = Date.parse(p.mergedAt) - Date.parse(opened);
        return Number.isNaN(ms) || ms < 0 ? [] : [ms];
      });
      const count = (state: string) =>
        inWin.filter((p) => p.reviewState === state).length;
      const approved = count("approved");
      const posted = count("posted");
      return [
        fingerprint,
        w.from,
        w.to,
        inWin.length,
        inWin.filter((p) => p.mergedAt).length,
        approved,
        posted,
        inWin.length - approved - posted,
        avg(inWin.flatMap((p) => p.reviewCycles ?? [])),
        avg(inWin.flatMap((p) => p.patchCycles ?? [])),
        median(timesToMerge),
      ];
    });
    return table(columns, rows);
  }

  // ─── Graceful degradation helpers ─────────────────────────────────────────

  private async safeCronStats(win: {
    from: string;
    to: string;
  }): Promise<CronRunTokenStats> {
    // The fetch is cached; the fallback sits outside the cache so a failed
    // read is never retained as zero aggregates.
    return this.cache
      .get(
        readKey({
          kind: "cronRunTokenStats",
          from: win.from,
          to: win.to,
          scope: this.accountScope,
        }),
        () => this.admin.cronRunTokenStats({ ...win, ...this.scope() }),
      )
      .catch((e) => {
        if (e instanceof AdminMetricsClientError) {
          console.error(
            `[metrics] cronRunTokenStats failed: ${e.message}; falling back to zero aggregates`,
          );
          return ZERO_CRON_STATS;
        }
        throw e;
      });
  }
}

/**
 * One definition per (accountId, cron id), first seen wins, `enabled` when any
 * duplicate listing enables it. Crons are per account, so the same id in two
 * accounts stays two definitions.
 */
export function perAccountCronDefs(
  defs: SystemCronRecord[],
): SystemCronRecord[] {
  const byKey = new Map<string, SystemCronRecord>();
  for (const d of defs) {
    const key = cronBucketKey(d.accountId, d.id);
    const seen = byKey.get(key);
    if (!seen) byKey.set(key, d);
    else if (d.enabled && !seen.enabled)
      byKey.set(key, { ...seen, enabled: true });
  }
  return [...byKey.values()];
}
