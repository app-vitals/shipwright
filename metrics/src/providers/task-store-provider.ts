/**
 * metrics/src/providers/task-store-provider.ts
 *
 * MetricsProvider backed by the Shipwright task store (tasks + PRs) and the
 * admin token-aggregation endpoints. Answers all 17 MetricQuery kinds by
 * aggregating client-side in TypeScript, emitting MetricTables. api.ts parses
 * the result positionally, so column shapes must remain stable across providers.
 *
 * Two token sources are combined with no double-counting (AC#2): cron-run
 * tokens (the "cron" session source) and chat-daily tokens (the "chat" session
 * source) are disjoint, so summing them field-wise is the correct total.
 *
 * Where a metric genuinely has no task-store equivalent (e.g. files-changed,
 * retries, fix-cascade depth — those lived only in the now-removed PostHog
 * event stream), the column is kept and filled with a neutral empty value
 * (null/0) rather than dropped: every kind must return a valid table (AC#1).
 */

import {
  calculateCost,
  normalizeModelToRateKey,
  OPUS_MODEL,
} from "@app-vitals/agent-lib/pricing";
import { resolveQueryRange } from "../formatters.ts";
import {
  type AdminMetricsClient,
  AdminMetricsClientError,
  type ChatTokenStats,
  type CronRunTokenStats,
  type TokenAggregate,
} from "../lib/admin-metrics-client.ts";
import { type Clock, SystemClock } from "../lib/clock.ts";
import { CoalescingCache } from "../lib/coalescing-cache.ts";
import {
  CRON_BUCKETS,
  type CronBucket,
  classifyCronTask,
  cronBucketKey,
  isShipped,
  slotOf,
} from "../lib/system-cron-buckets.ts";
import {
  DEFAULT_READINESS_CHANGE_WINDOW,
  inWindow,
  type PrRecord,
  prAnchor,
  type ReadinessCatalogueRecord,
  type ReadinessSummaryRecord,
  type SystemCronRecord,
  type TaskRecord,
  type TaskStoreClient,
} from "../lib/task-store-client.ts";
import type {
  DrillDownFilter,
  FilteredCount,
  MetricQuery,
  MetricsProvider,
  MetricTable,
  QueryDateRange,
  SystemCronMetrics,
  SystemCronMetricsRow,
} from "../metrics-provider.ts";
import {
  accountScope,
  deriveSubset,
  isSupersetRead,
  type ReadFilter,
  readKey,
  type WindowedRead,
  windowedReadKey,
} from "./task-store-reads.ts";

const DASHBOARD_TZ = "America/Los_Angeles";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A repo's latest coverage snapshot older than this is flagged `stale`. */
const COVERAGE_STALE_DAYS = 14;

// Completed / terminal statuses (treated as "completed").
const COMPLETED_STATUSES = new Set(["merged", "done", "deployed", "released"]);
const BLOCKED_STATUS = "blocked";

// Task-store PR review-state that denotes an approved ("ship it") review. The
// live task store records `reviewState` as one of `approved | posted | pending`.
const SHIP_IT_REVIEW_STATE = "approved";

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

const ZERO_CHAT_STATS: ChatTokenStats = {
  totals: ZERO_AGG,
  byAgent: [],
  byModel: [],
  daily: [],
};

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

function dayBucket(ts: string): string {
  const d = new Date(ts);
  // Same result toLocaleDateString gave for an unparseable timestamp.
  return Number.isNaN(d.getTime()) ? "Invalid Date" : DAY_FORMAT.format(d);
}

/**
 * Monday-anchored ISO-week bucket (YYYY-MM-DD of that week's Monday), derived
 * from the DASHBOARD_TZ calendar day. Pure string/UTC date arithmetic on the
 * already-resolved LA calendar date — no further timezone conversion needed.
 */
function weekBucket(ts: string): string {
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

/** When a completed task lands, for day-bucketing. */
function completionTs(t: TaskRecord): string | null {
  return t.completedAt ?? t.mergedAt ?? null;
}

// ─── Token column helpers ─────────────────────────────────────────────────────

const TOKEN_BASE_COLUMNS = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "total_tokens",
];

function tokenColumns(groupCol?: string): string[] {
  return groupCol ? [groupCol, ...TOKEN_BASE_COLUMNS] : TOKEN_BASE_COLUMNS;
}

function tokenCells(a: TokenAggregate): number[] {
  return [a.input, a.output, a.cacheRead, a.cacheCreation, a.total];
}

function addAggregates(a: TokenAggregate, b: TokenAggregate): TokenAggregate {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheCreation: a.cacheCreation + b.cacheCreation,
    total: a.total + b.total,
    costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0),
  };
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
    levelDistribution,
    percentAtOrAboveFloor:
      fresh.length === 0
        ? null
        : Math.round((atFloor / fresh.length) * 1000) / 10,
  };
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
   */
  constructor(
    private readonly taskStore: TaskStoreClient,
    private readonly admin: AdminMetricsClient,
    private readonly clock: Clock = SystemClock(),
    private readonly repo?: string,
    private readonly cacheTtlMs = 60_000,
    private readonly account?: string,
    sharedCache?: CoalescingCache,
  ) {
    this.cache =
      sharedCache ?? new CoalescingCache(this.clock, this.cacheTtlMs);
    this.accountScope = accountScope(account);
  }

  private readonly views = new Map<string, TaskStoreProvider>();

  /**
   * The provider answering for `account`: this one when it already serves it,
   * otherwise a view over the same clients and cache. Cache keys carry the
   * account, so views never share an entry across accounts. `undefined` keeps
   * this provider's own scope; `null` means all accounts.
   */
  private forAccount(account: string | null | undefined): TaskStoreProvider {
    if (account === undefined || (account ?? undefined) === this.account) {
      return this;
    }
    const key = account ?? "";
    let view = this.views.get(key);
    if (!view) {
      view = new TaskStoreProvider(
        this.taskStore,
        this.admin,
        this.clock,
        this.repo,
        this.cacheTtlMs,
        account ?? undefined,
        this.cache,
      );
      this.views.set(key, view);
    }
    return view;
  }

  /** `{ accountId }` for a single-account read; undefined for all accounts. */
  private scope(): { accountId: string } | undefined {
    return this.account ? { accountId: this.account } : undefined;
  }

  async query(q: MetricQuery): Promise<MetricTable> {
    const view = this.forAccount(q.account);
    if (view !== this) return view.query({ ...q, account: undefined });
    // Coverage: latest per repo is range-independent; the trend uses `range`.
    if (q.kind === "coverage") {
      return this.coverage(resolveQueryRange(q.range ?? "today", this.clock));
    }
    const win = resolveQueryRange(q.range, this.clock);
    switch (q.kind) {
      case "summary":
        return this.summary(win);
      case "summaryCycleTime":
        return this.summaryCycleTime(win);
      case "trends":
        return this.trends(win);
      case "featuresTasks":
        return this.featuresTasks(win);
      case "featuresCi":
        return this.featuresCi(win);
      case "featuresReviews":
        return this.featuresReviews(win);
      case "queueFunnel":
        return this.queueFunnel(win);
      case "queueCycleStarted":
        return this.cycleRows(win, "started");
      case "queueCycleMerged":
        return this.cycleRows(win, "merged");
      case "mergedPrsByRepo":
        return this.mergedPrsByRepo(win, q.groupBy);
      case "prOutcomes":
        return this.prOutcomes(win);
      case "tokensTotals":
        return this.tokensTotals(win);
      case "tokensBySessionType":
        return this.tokensBySessionType(win);
      case "tokensByAgent":
        return this.tokensByAgent(win);
      case "tokensTrends":
        return this.tokensTrends(win);
      case "tokensByAgentBySessionType":
        return this.tokensByAgentBySessionType(win);
      case "tokensByAgentByCron":
        return this.tokensByAgentByCron(win);
      case "tokensByAgentByModel":
        return this.tokensByAgentByModel(win);
      case "tokensByAgentByCronModel":
        return this.tokensByAgentByCronModel(win);
      case "costEfficiency":
        return this.costEfficiency(win);
    }
  }

  /**
   * System-cron work metrics (SCM-8.3): one row per registered cron, derived
   * from task status and linked-PR state only. Reads go through the metrics
   * service's own account-wide token (agent tokens would see only
   * assignee=agent OR repo IN agent repos), never the repo-scoped public
   * provider — so `this.repo` is deliberately not applied.
   */
  async readiness(
    account?: string | null,
    changeWindowDays: number = DEFAULT_READINESS_CHANGE_WINDOW,
  ): Promise<ReadinessSummaryRecord> {
    const view = this.forAccount(account);
    if (view !== this) return view.readiness(undefined, changeWindowDays);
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

  /** Static readiness catalogue; identical for every account, so one cache entry. */
  async readinessCatalogue(): Promise<ReadinessCatalogueRecord> {
    return this.cache.get(readKey({ kind: "readinessCatalogue" }), () =>
      this.taskStore.getReadinessCatalogue(),
    );
  }

  async systemCrons(
    range: QueryDateRange,
    account?: string | null,
  ): Promise<SystemCronMetrics> {
    const view = this.forAccount(account);
    if (view !== this) return view.systemCrons(range);
    const win = resolveQueryRange(range, this.clock);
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
      repo: this.repo ?? null,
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

    const shipIt = prs.filter(
      (p) => p.reviewState === SHIP_IT_REVIEW_STATE,
    ).length;

    // Interim proxy for true review-findings tracking (deferred — needs a
    // schema decision): reviewCycles + patchCycles per PR, averaged. This is
    // an iteration count, not a findings count.
    const avgReviewIterations = avg(
      prs.map((p) => (num(p.reviewCycles) ?? 0) + (num(p.patchCycles) ?? 0)),
    );

    // Shipwright-authored PRs merged in the period (POM-1.1/1.2/4.1 origin
    // tracking) — same origin/state predicate mergedPrsByRepo uses, just
    // collapsed to a single total instead of a repo × origin breakdown.
    const shipwrightPrsMerged = prs.filter(
      (p) => p.state === "merged" && p.origin === "shipwright",
    ).length;

    const columns = [
      "tasks_completed",
      "tasks_blocked",
      "avg_actual_hours",
      "avg_estimated_hours",
      "avg_retries",
      "avg_files_changed",
      "ci_gates_total",
      "ci_first_pass",
      "avg_fix_attempts",
      "simplify_total",
      "simplify_total_fixes",
      "simplify_avg_dry",
      "simplify_avg_dead_code",
      "simplify_avg_naming",
      "simplify_avg_complexity",
      "simplify_avg_consistency",
      "reviews_total",
      "reviews_ship_it",
      "avg_review_iterations",
      "shipwright_prs_merged",
      "complexity_1",
      "complexity_2",
      "complexity_3",
      "complexity_4",
      "complexity_5",
      "avg_fix_cascade_depth",
      "coverage_reports",
      "avg_coverage_delta",
    ];

    const row = [
      completed.length,
      blocked.length,
      avg(completed.map(cycleHours)), // actual hours ≈ cycle time
      avg(completed.map((t) => num(t.hours))), // estimated hours
      null, // avg_retries — no task-store source
      null, // avg_files_changed — no task-store source
      ciTasks.length,
      ciFirst,
      avg(ciTasks.map((t) => num(t.ciFixAttempts))),
      completed.filter((t) => num(t.simplifyTotal) !== null).length, // simplify_total = tasks with a simplify pass
      sum(completed.map((t) => num(t.simplifyTotal))), // simplify_total_fixes
      avg(completed.map((t) => num(t.simplifyDry))),
      avg(completed.map((t) => num(t.simplifyDeadCode))),
      avg(completed.map((t) => num(t.simplifyNaming))),
      avg(completed.map((t) => num(t.simplifyComplexity))),
      avg(completed.map((t) => num(t.simplifyConsistency))),
      prs.length,
      shipIt,
      avgReviewIterations,
      shipwrightPrsMerged,
      complexityCount(1),
      complexityCount(2),
      complexityCount(3),
      complexityCount(4),
      complexityCount(5),
      null, // avg_fix_cascade_depth — no task-store source
      completed.filter((t) => num(t.coverageDelta) !== null).length, // coverage_reports
      avg(completed.map((t) => num(t.coverageDelta))), // avg_coverage_delta
    ];

    return table(columns, [row]);
  }

  /**
   * Structured diagnostic (STB-1.1): the window has completed tasks but the
   * PR read came back empty — the usual cause is a task-store token that is
   * scoped such that GET /prs returns nothing, which renders the SHIP IT KPI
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
      repo: this.repo ?? null,
      tasks: tasksCompleted,
      tasksTotal,
      prsPreWindow,
      prsPostWindow,
    });
  }

  // ─ Summary cycle time ─

  private async summaryCycleTime(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const tasks = await this.tasks(win);
    const positive = tasks
      .filter(isCompleted)
      .map(cycleHours)
      .filter((h): h is number => h !== null && h > 0);
    const avgHours = positive.length
      ? positive.reduce((a, b) => a + b, 0) / positive.length
      : null;
    return table(["avg_cycle_time_hours"], [[avgHours]]);
  }

  // ─ Trends ─

  private async trends(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [tasks, prs] = await Promise.all([this.tasks(win), this.prs(win)]);
    const completed = tasks.filter(isCompleted);

    // Bucket every row once: dayBucket formats a timezone date per call, so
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
      if (ts) push(completedByDay, dayBucket(ts), t);
    }
    for (const t of tasks) {
      if (!t.startedAt) continue;
      const day = dayBucket(t.startedAt);
      push(startedByDay, day, t);
      if (t.status === BLOCKED_STATUS) push(blockedByDay, day, t);
    }
    for (const p of prs) {
      const ts = p.mergedAt ?? p.createdAt;
      if (ts) push(prsByDay, dayBucket(ts), p);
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
      "reviews",
      "tasks_started",
      "reviews_ship_it",
      "avg_actual_hours",
      "avg_estimated_hours",
      "avg_retries",
      "avg_files_changed",
      "avg_fix_attempts",
      "avg_cycle_time_hours",
      "shipwright_prs_merged",
      "simplify_avg_dry",
      "simplify_avg_dead_code",
      "simplify_avg_naming",
      "simplify_avg_complexity",
      "simplify_avg_consistency",
      "avg_review_findings",
      "coverage_reports",
      "avg_coverage_delta",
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

      const positiveCycle = c
        .map(cycleHours)
        .filter((h): h is number => h !== null && h > 0);
      const avgCycle = positiveCycle.length
        ? positiveCycle.reduce((a, b) => a + b, 0) / positiveCycle.length
        : null;

      // Shipwright-authored PRs merged in this period — bucketed the same
      // way reviews_ship_it is (over dayPrs, keyed by mergedAt ?? createdAt).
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
        sum(c.map((t) => num(t.simplifyTotal))),
        blockedOn(p).length,
        dayPrs.length,
        startedOn(p).length,
        dayPrs.filter((pr) => pr.reviewState === SHIP_IT_REVIEW_STATE).length,
        avg(c.map(cycleHours)), // avg_actual_hours ≈ cycle time
        avg(c.map((t) => num(t.hours))),
        null, // avg_retries — no source
        null, // avg_files_changed — no source
        avg(ciTasks.map((t) => num(t.ciFixAttempts))),
        avgCycle,
        shipwrightPrsMergedInPeriod,
        avg(c.map((t) => num(t.simplifyDry))),
        avg(c.map((t) => num(t.simplifyDeadCode))),
        avg(c.map((t) => num(t.simplifyNaming))),
        avg(c.map((t) => num(t.simplifyComplexity))),
        avg(c.map((t) => num(t.simplifyConsistency))),
        null, // avg_review_findings — task-store PR records carry no findings count
        c.filter((t) => num(t.coverageDelta) !== null).length, // coverage_reports
        avg(c.map((t) => num(t.coverageDelta))), // avg_coverage_delta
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

  /**
   * Groups PR records by feature prefix, originating from `tasks` rather than
   * the since-removed stored `PullRequest.taskId` column — that field was
   * populated only ~10% of the time (0% in several repos), so grouping from
   * it silently dropped the large majority of PRs. Each task supplies its own id-derived prefix and its `.pr`
   * field is matched against the fetched PR list by (repo, prNumber) to find
   * the PR record to attach. Because the loop is per-task, a PR shared by
   * multiple tasks (the bundle case) is attached under each of those tasks'
   * own feature buckets rather than only one.
   */
  private groupPrsByPrefix(
    tasks: TaskRecord[],
    prs: PrRecord[],
  ): Map<string, PrRecord[]> {
    const map = new Map<string, PrRecord[]>();
    for (const t of tasks) {
      const prefix = featurePrefix(t.id);
      if (!prefix) continue;
      if (t.pr == null) continue;
      // `Task.repo` is nullable (a legal state for unscoped tasks; see
      // docs/task-store.md), whereas `PullRequest.repo` is always a non-null
      // string. A strict `p.repo === t.repo` therefore silently drops every
      // null-repo task's PR — the same silent-drop class this method exists to
      // fix. Treat a null/undefined `t.repo` as unscoped and match on prNumber
      // alone; otherwise require the repo to match so two PRs sharing a number
      // across repos can't be confused.
      const pr = prs.find(
        (p) => (t.repo == null || p.repo === t.repo) && p.prNumber === t.pr,
      );
      if (!pr) continue;
      const arr = map.get(prefix) ?? [];
      arr.push(pr);
      map.set(prefix, arr);
    }
    return map;
  }

  private async featuresTasks(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const tasks = await this.tasks(win);
    const groups = this.groupTasksByPrefix(tasks.filter(isCompleted));
    const columns = [
      "feature_prefix",
      "tasks_completed",
      "avg_actual_h",
      "avg_estimated_h",
    ];
    const rows = [...groups.entries()]
      .map(([prefix, group]) => [
        prefix,
        group.length,
        avg(group.map(cycleHours)),
        avg(group.map((t) => num(t.hours))),
      ])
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

  private async featuresReviews(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [tasks, prs] = await Promise.all([this.tasks(win), this.prs(win)]);
    const groups = this.groupPrsByPrefix(tasks, prs);
    const columns = ["feature_prefix", "reviews_total", "reviews_ship_it"];
    const rows = [...groups.entries()].map(([prefix, group]) => [
      prefix,
      group.length,
      group.filter((p) => p.reviewState === SHIP_IT_REVIEW_STATE).length,
    ]);
    return table(columns, rows);
  }

  // ─ Queue ─

  private async queueFunnel(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [tasks, prs] = await Promise.all([this.tasks(win), this.prs(win)]);
    const started = tasks.filter((t) => t.startedAt != null);
    const merged = tasks.filter(isCompleted);
    const blocked = tasks.filter((t) => t.status === BLOCKED_STATUS);
    const approved = prs.filter((p) => p.reviewState === SHIP_IT_REVIEW_STATE);

    const columns = [
      "tasks_started",
      "tasks_approved",
      "tasks_merged",
      "tasks_blocked",
      "avg_review_findings",
    ];
    const row = [
      started.length,
      approved.length,
      merged.length,
      blocked.length,
      null, // avg_review_findings — task-store PR records carry no findings count
    ];
    return table(columns, [row]);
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
    const scope = this.repo ?? null;
    const [latest, rawHistory] = await Promise.all([
      this.cache.get(
        readKey({ kind: "coverageLatest", scope, account: this.account }),
        () =>
          this.taskStore.listLatestCoverage({
            repo: this.repo,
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
            repo: this.repo,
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

  private async cycleRows(
    win: { from: string; to: string },
    which: "started" | "merged",
  ): Promise<MetricTable> {
    const tasks = await this.tasks(win);
    const columns = ["task_id", "timestamp"];
    const rows: unknown[][] = [];
    for (const t of tasks) {
      if (which === "started") {
        if (t.startedAt) rows.push([t.id, t.startedAt]);
      } else {
        const ts = completionTs(t);
        if (isCompleted(t) && ts) rows.push([t.id, ts]);
      }
    }
    return table(columns, rows);
  }

  // ─ Tokens ─

  private async tokensTotals(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [cron, chat] = await Promise.all([
      this.safeCronStats(win),
      this.safeChatStats(win),
    ]);
    // Disjoint sources — summing field-wise is correct, no double count.
    const total = addAggregates(cron.totals, chat.totals);
    return table(
      [...tokenColumns(), "cost_usd"],
      [[...tokenCells(total), total.costUsd ?? 0]],
    );
  }

  private async tokensBySessionType(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [cron, chat] = await Promise.all([
      this.safeCronStats(win),
      this.safeChatStats(win),
    ]);
    const rows = [
      ["cron", ...tokenCells(cron.totals), cron.totals.costUsd ?? 0],
      ["chat", ...tokenCells(chat.totals), chat.totals.costUsd ?? 0],
    ].sort((a, b) => Number(b[5]) - Number(a[5]));
    return table([...tokenColumns("session_type"), "cost_usd"], rows);
  }

  private async tokensByAgent(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [cron, chat] = await Promise.all([
      this.safeCronStats(win),
      this.safeChatStats(win),
    ]);
    const byAgent = new Map<string, TokenAggregate>();
    for (const a of [...cron.byAgent, ...chat.byAgent]) {
      const prev = byAgent.get(a.key);
      byAgent.set(a.key, prev ? addAggregates(prev, a) : a);
    }
    const rows = [...byAgent.entries()]
      .map(([key, a]) => [key, ...tokenCells(a), a.costUsd ?? 0])
      .sort((x, y) => Number(y[5]) - Number(x[5]));
    return table([...tokenColumns("agent_id"), "cost_usd"], rows);
  }

  private async tokensTrends(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [cron, chat] = await Promise.all([
      this.safeCronStats(win),
      this.safeChatStats(win),
    ]);
    const byDay = new Map<string, TokenAggregate>();
    for (const d of [...cron.daily, ...chat.daily]) {
      const prev = byDay.get(d.period);
      byDay.set(d.period, prev ? addAggregates(prev, d) : d);
    }
    const rows = [...byDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([period, a]) => [period, ...tokenCells(a)]);
    return table(tokenColumns("period"), rows);
  }

  private async tokensByAgentBySessionType(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [cron, chat] = await Promise.all([
      this.safeCronStats(win),
      this.safeChatStats(win),
    ]);
    const rows: unknown[][] = [];
    for (const a of cron.byAgent) {
      rows.push([a.key, "cron", ...tokenCells(a), a.costUsd ?? 0]);
    }
    for (const a of chat.byAgent) {
      rows.push([a.key, "chat", ...tokenCells(a), a.costUsd ?? 0]);
    }
    rows.sort((a, b) => Number(b[6]) - Number(a[6]));
    return table(
      ["agent_id", "session_type", ...tokenColumns(), "cost_usd"],
      rows,
    );
  }

  private async tokensByAgentByCron(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    // Cron-only: chat has no cron name. Grouped by (cronId, phase) at the
    // admin layer (WL-3.5) — a row's `phase` is null for legacy runs, so
    // this is a straight pass-through, not a re-group.
    const cron = await this.safeCronStats(win);
    const rows = cron.byCron
      .map((a) => [
        a.key1,
        a.key2,
        a.phase ?? null,
        ...tokenCells(a),
        a.costUsd ?? 0,
      ])
      .sort((a, b) => Number(b[7]) - Number(a[7]));
    return table(
      ["agent_id", "cron_name", "phase", ...tokenColumns(), "cost_usd"],
      rows,
    );
  }

  private async tokensByAgentByModel(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const [cron, chat] = await Promise.all([
      this.safeCronStats(win),
      this.safeChatStats(win),
    ]);

    // Merge cron byModel + chat byModel into a single (agentId, model) map,
    // summing token counts across the two disjoint session sources.
    type Cells = {
      input: number;
      output: number;
      cacheRead: number;
      cacheCreation: number;
      costUsd: number;
    };
    const merged = new Map<string, Cells>();
    const add = (
      key1: string,
      key2: string,
      a: {
        input: number;
        output: number;
        cacheRead: number;
        cacheCreation: number;
        costUsd?: number;
      },
    ) => {
      const k = `${key1}\0${key2}`;
      const existing = merged.get(k) ?? {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreation: 0,
        costUsd: 0,
      };
      merged.set(k, {
        input: existing.input + a.input,
        output: existing.output + a.output,
        cacheRead: existing.cacheRead + a.cacheRead,
        cacheCreation: existing.cacheCreation + a.cacheCreation,
        costUsd: existing.costUsd + (a.costUsd ?? 0),
      });
    };

    for (const a of cron.byModel) add(a.key1, a.key2, a);
    for (const a of chat.byModel) add(a.key1, a.key2, a);

    const rows = [...merged.entries()]
      .map(([k, v]) => {
        const [key1, key2] = k.split("\0") as [string, string];
        return [
          key1,
          key2,
          v.input,
          v.output,
          v.cacheRead,
          v.cacheCreation,
          v.input + v.output + v.cacheRead + v.cacheCreation,
          v.costUsd,
        ];
      })
      .sort((a, b) => Number(b[7]) - Number(a[7]));

    return table(["agent_id", "model", ...tokenColumns(), "cost_usd"], rows);
  }

  private async tokensByAgentByCronModel(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    // Cron-only: chat has no cron dimension (same reasoning as
    // tokensByAgentByCron). Grouped by (cronId, phase, model) at the admin
    // layer (WL-3.5) — a straight pass-through of the `phase` field.
    const cron = await this.safeCronStats(win);
    const rows = cron.byCronModel
      .map((a) => {
        const sepIdx = a.key1.indexOf(":");
        const agentId = sepIdx === -1 ? a.key1 : a.key1.slice(0, sepIdx);
        const cronName = sepIdx === -1 ? "" : a.key1.slice(sepIdx + 1);
        return [
          agentId,
          cronName,
          a.key2,
          a.phase ?? null,
          ...tokenCells(a),
          a.costUsd ?? 0,
        ];
      })
      .sort((a, b) => Number(b[8]) - Number(a[8]));
    return table(
      [
        "agent_id",
        "cron_name",
        "model",
        "phase",
        ...tokenColumns(),
        "cost_usd",
      ],
      rows,
    );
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
        if (!p.mergedAt || !p.createdAt) return [];
        const ms = Date.parse(p.mergedAt) - Date.parse(p.createdAt);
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

  private async safeChatStats(win: {
    from: string;
    to: string;
  }): Promise<ChatTokenStats> {
    return this.cache
      .get(
        readKey({
          kind: "chatTokenStats",
          from: win.from,
          to: win.to,
          scope: this.accountScope,
        }),
        () => this.admin.chatTokenStats({ ...win, ...this.scope() }),
      )
      .catch((e) => {
        if (e instanceof AdminMetricsClientError) {
          console.error(
            `[metrics] chatTokenStats failed: ${e.message}; falling back to zero aggregates`,
          );
          return ZERO_CHAT_STATS;
        }
        throw e;
      });
  }

  // ─ Cost efficiency ─

  /**
   * costEfficiency() — reads run-level cost data from admin cronRunTokenStats.
   *
   * Computes routedUsd (actual cost from admin aggregate) and opusUsd (all-Opus
   * counterfactual via calculateCost) for each model family at three scopes.
   * No Task or TaskRecord dependency.
   *
   * Columns: scope, model_family, routed_usd, opus_usd, savings_usd
   *   - scope="fleet"          → fleet-wide totals from byModel (summed across agents)
   *   - scope="agent:<agentId>"→ per-agent/per-model from byModel (individual agent rows)
   *   - scope="cron:<key1>"   → per-cron×model from byCronModel
   */
  private async costEfficiency(win: {
    from: string;
    to: string;
  }): Promise<MetricTable> {
    const columns = [
      "scope",
      "model_family",
      "routed_usd",
      "opus_usd",
      "savings_usd",
    ];

    const cronStats = await this.safeCronStats(win);

    const rows: unknown[][] = [];

    // ── Fleet-wide rows (byModel aggregated across all agents) ────────────────
    // Collapse multiple agents' byModel rows into a single per-model-family total.
    const fleetByModel = new Map<
      string,
      {
        input: number;
        output: number;
        cacheRead: number;
        cacheCreation: number;
        costUsd: number;
      }
    >();

    for (const entry of cronStats.byModel) {
      const modelFamily = normalizeModelToRateKey(entry.key2) ?? entry.key2;
      const existing = fleetByModel.get(modelFamily);
      if (existing) {
        existing.input += entry.input;
        existing.output += entry.output;
        existing.cacheRead += entry.cacheRead;
        existing.cacheCreation += entry.cacheCreation;
        existing.costUsd += entry.costUsd ?? 0;
      } else {
        fleetByModel.set(modelFamily, {
          input: entry.input,
          output: entry.output,
          cacheRead: entry.cacheRead,
          cacheCreation: entry.cacheCreation,
          costUsd: entry.costUsd ?? 0,
        });
      }
    }

    for (const [modelFamily, agg] of fleetByModel) {
      const routedUsd = agg.costUsd;
      const opusUsd = calculateCost(
        {
          input_tokens: agg.input,
          output_tokens: agg.output,
          cache_read_input_tokens: agg.cacheRead,
          cache_creation_input_tokens: agg.cacheCreation,
        },
        OPUS_MODEL,
      );
      const savingsUsd = opusUsd - routedUsd;
      rows.push(["fleet", modelFamily, routedUsd, opusUsd, savingsUsd]);
    }

    // ── Per-agent/per-model rows (byModel, individual agent entries) ─────────
    for (const entry of cronStats.byModel) {
      const modelFamily = normalizeModelToRateKey(entry.key2) ?? entry.key2;
      const routedUsd = entry.costUsd ?? 0;
      const opusUsd = calculateCost(
        {
          input_tokens: entry.input,
          output_tokens: entry.output,
          cache_read_input_tokens: entry.cacheRead,
          cache_creation_input_tokens: entry.cacheCreation,
        },
        OPUS_MODEL,
      );
      const savingsUsd = opusUsd - routedUsd;
      rows.push([
        `agent:${entry.key1}`,
        modelFamily,
        routedUsd,
        opusUsd,
        savingsUsd,
      ]);
    }

    // ── Per-cron×model rows (byCronModel) ────────────────────────────────────
    for (const entry of cronStats.byCronModel) {
      const modelFamily = normalizeModelToRateKey(entry.key2) ?? entry.key2;
      const routedUsd = entry.costUsd ?? 0;
      const opusUsd = calculateCost(
        {
          input_tokens: entry.input,
          output_tokens: entry.output,
          cache_read_input_tokens: entry.cacheRead,
          cache_creation_input_tokens: entry.cacheCreation,
        },
        OPUS_MODEL,
      );
      const savingsUsd = opusUsd - routedUsd;
      rows.push([
        `cron:${entry.key1}`,
        modelFamily,
        routedUsd,
        opusUsd,
        savingsUsd,
      ]);
    }

    return table(columns, rows);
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
