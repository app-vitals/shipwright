/**
 * metrics/src/metrics-provider.ts
 * Backend-agnostic read seam for the metrics dashboard.
 *
 * A `MetricsProvider` answers typed `MetricQuery` requests and returns a
 * `MetricTable` (an alias of the shared result shape) so the handlers in
 * api.ts are identical regardless of which backend served the data.
 * No HogQL string ever crosses the handler↔provider boundary.
 */

import type {
  AdherenceCompare,
  AdherenceItemRuns,
  AdherenceReadFilters,
  AdherenceSkipped,
  AdherenceSummary,
  AdherenceTrend,
  RunsSummary,
} from "./lib/admin-metrics-client.ts";
import type { BlockedWork } from "./lib/blocked-work.ts";
import type { CsvCell } from "./lib/csv.ts";
import type {
  MissedPr,
  PerfectPrGroup,
  PerfectPrResult,
} from "./lib/perfect-pr.ts";
import type { SiblingUsefulnessResult } from "./lib/sibling-usefulness.ts";
import type { StageNumbers } from "./lib/stage-metrics.ts";
import type {
  BlockSubjectKind,
  ReadinessCatalogueRecord,
  ReadinessSummaryRecord,
  ReviewPassSummaryRecord,
} from "./lib/task-store-client.ts";
import type { OutcomeGroup, PlanRow } from "./providers/plan-grouping.ts";
import type { DatePreset, DateRange, HogQLResult } from "./types.ts";

/** Preset or custom date range accepted by all metric queries. */
export type QueryDateRange = DatePreset | DateRange;

/** Grouping granularity for the trends endpoint. */
export type TrendsGroupBy = "day" | "week" | "hour";

/** Grouping granularity for the merged-PRs-by-repo endpoint (no "hour" bucket — PR merges are sparse enough that day/week are the only useful buckets). */
type MergedPrsGroupBy = "day" | "week";

/** The stage-by-stage numbers over a resolved range (Quality tab). */
export interface StageMetrics {
  from: string;
  to: string;
  stages: StageNumbers;
  meta: { generatedAt: string };
}

/** The sibling usefulness figures per repo over a resolved range (Quality tab). */
export interface SiblingUsefulnessMetrics extends SiblingUsefulnessResult {
  from: string;
  to: string;
  meta: { generatedAt: string };
}

/**
 * Perfect-PR `groupBy`: `day`/`week` pick the trend bucket; `repo`/`account`
 * keep the weekly trend and add per-group figures.
 */
export type PerfectPrGroupBy = "day" | "week" | "repo" | "account";

/** Perfect-PR extras: the missed-PR list is opt-in. */
export interface PerfectPrOptions {
  includeMissed?: boolean;
  /** Most missed PRs listed (default 50); `missedTotal` is the full count. */
  limit?: number;
}

/** The perfect-PR figures over a resolved range (Quality tab). */
export interface PerfectPrMetrics extends PerfectPrResult {
  from: string;
  to: string;
  /** groupBy=repo|account only: one figure set per repo or account. */
  groups?: PerfectPrGroup[];
  /** includeMissed only: the period's missed PRs, newest first, up to `limit`. */
  missedPrs?: MissedPr[];
  /** includeMissed only: the full missed count before `limit`. */
  missedTotal?: number;
  meta: { generatedAt: string };
}

/** Dashboard timezone — all date windows are anchored to LA wall clock. */
export const DASHBOARD_TZ = "America/Los_Angeles";

/** Result shape every backend returns — an alias, NOT a narrowing. */
export type MetricTable = HogQLResult;

/** The typed read queries the dashboard issues. */
export type MetricQuery = MetricQueryKind & Scope;

type MetricQueryKind =
  | { kind: "summary"; range: QueryDateRange }
  | { kind: "trends"; range: QueryDateRange; groupBy: TrendsGroupBy }
  | { kind: "featuresTasks"; range: QueryDateRange }
  | { kind: "featuresCi"; range: QueryDateRange }
  | {
      kind: "mergedPrsByRepo";
      range: QueryDateRange;
      groupBy: MergedPrsGroupBy;
    }
  // Latest coverage per repo (always "now") + a trend over `range`
  // (defaults to "today", like the other endpoints).
  | { kind: "coverage"; range?: QueryDateRange }
  | { kind: "prOutcomes"; range: QueryDateRange };

// ─── System-cron work metrics (SCM-8.3) ─────────────────────────────────────

/** Task-store `GET /tasks` params that list exactly the rows behind a count. */
export type DrillDownFilter = Record<string, string>;

/** A count plus the filter params of its drill-down list. */
export interface FilteredCount {
  count: number;
  filter: DrillDownFilter;
}

/** One registered system cron's work over the queried range. */
export interface SystemCronMetricsRow {
  id: string;
  /** Account the cron belongs to; the same id in two accounts is two rows. */
  accountId: string;
  name: string;
  enabled: boolean;
  schedule: string;
  /** Distinct fired slots that created at least one task in range. */
  fires: FilteredCount;
  /** SC- tasks created in range. Equals the sum of `buckets`. */
  tasksCreated: FilteredCount;
  buckets: {
    shipped: FilteredCount;
    inFlight: FilteredCount;
    stuck: FilteredCount;
    failed: FilteredCount;
    noOp: FilteredCount;
    pending: FilteredCount;
  };
  /** Cron-origin tasks (same originRef) whose source is not system-cron. */
  followOn: { created: FilteredCount; shipped: FilteredCount };
}

export interface SystemCronMetrics {
  from: string;
  to: string;
  crons: SystemCronMetricsRow[];
  meta: {
    generatedAt: string;
    /** Distinct repos across the cron-origin tasks in range. */
    repoCount: number;
    /** The account every registered cron belongs to; null when mixed/none. */
    accountId: string | null;
  };
}

// ─── Back to the plan (metrics-quality-tab-5.10) ────────────────────────────

/** Planning choices against outcomes, and the plans whose tasks miss most. */
export interface BackToThePlan {
  from: string;
  to: string;
  /** Tasks and verdict rates per planned complexity (key null = none set). */
  byComplexity: OutcomeGroup[];
  /**
   * Tasks and verdict rates per starting point (prd, plan-session, cron,
   * skill, task, unknown), derived on read; same shape as byComplexity.
   */
  byEntryPoint: OutcomeGroup[];
  /** Tasks and verdict rates per planned model (key null = none set). */
  byModel: OutcomeGroup[];
  /** Plans with ten or more tasks in range, worst share perfect first. */
  plans: PlanRow[];
  meta: { generatedAt: string; accountId: string | null };
}

// ─── CSV exports (metrics-operations-tab-6.2) ───────────────────────────────

/** The five export groups; the slug is the route suffix and file-name part. */
export type ExportGroup =
  | "merged-prs"
  | "headline"
  | "system-crons"
  | "coverage"
  | "readiness";

/** Header row of each group's file (an `account` column is prepended for all-accounts exports). */
export const EXPORT_COLUMNS: Record<ExportGroup, readonly string[]> = {
  "merged-prs": [
    "repo",
    "number",
    "title",
    "opened_by",
    "author",
    "merged_at",
    "task",
  ],
  headline: [
    "id",
    "title",
    "session",
    "repo",
    "source",
    "status",
    "model",
    "complexity",
    "started_at",
    "pr_opened_at",
    "merged_at",
    "deployed_at",
    "pr_number",
  ],
  "system-crons": ["cron", "repo", "outcome", "pr_number", "created_at"],
  coverage: [
    "repo",
    "commit",
    "lines_covered",
    "lines_total",
    "branches_covered",
    "branches_total",
    "functions_covered",
    "functions_total",
    "measured_at",
  ],
  readiness: ["repo", "level", "check", "owning_cron"],
};

export const EXPORT_GROUPS = Object.keys(EXPORT_COLUMNS) as ExportGroup[];

/**
 * Quality export groups (metrics-quality-tab-6.1): their own list, registered
 * only while the Quality tab switch is on. The slug is the route suffix under
 * /metrics/export/.
 */
export type QualityExportGroup =
  | "quality/perfect-pr"
  | "quality/reviewers"
  | "quality/plan"
  | "quality/adherence"
  | "quality/adherence-skipped"
  | "quality/blocks";

export const QUALITY_EXPORT_COLUMNS: Record<
  QualityExportGroup,
  readonly string[]
> = {
  "quality/perfect-pr": [
    "repo",
    "number",
    "title",
    "opened_at",
    "merged_at",
    "commits_at_open",
    "commits_at_merge",
    "ci_fix_attempts",
    "review_rounds",
    "patch_rounds",
    "commits_verdict",
    "ci_verdict",
    "review_verdict",
    "outcome",
    "parts_missed",
    "tasks",
    "entry_point",
    "plugin_version",
  ],
  "quality/reviewers": [
    "repo",
    "pr_number",
    "pass",
    "reviewers",
    "verification",
    "posted",
    "file",
    "line",
    "title",
    "severity",
    "category",
    "confidence",
    "criteria_coverage",
    "plugin_version",
    "thread_id",
    "outcome",
  ],
  "quality/plan": [
    "id",
    "title",
    "session",
    "plan",
    "spec",
    "planned_model",
    "planned_complexity",
    "pr_number",
    "outcome",
    "entry_point",
  ],
  "quality/adherence": [
    "command",
    "step",
    "proof_kind",
    "followed",
    "skipped",
    "skipped_with_reason",
    "skipped_no_reason",
    "unmeasured",
    "plugin_version",
    "skipped_no_reason_given",
    "skipped_not_recorded",
  ],
  "quality/adherence-skipped": [
    "command",
    "run_id",
    "started_at",
    "repo",
    "pr_number",
    "step",
    "step_title",
    "reason",
    "reason_source",
  ],
  "quality/blocks": [
    "subject_kind",
    "subject_id",
    "repo",
    "category",
    "code",
    "resolver",
    "start",
    "end",
    "duration_ms",
    "ended_by",
    "reason",
    "reason_source",
    "started_method",
  ],
};

export const QUALITY_EXPORT_GROUPS = Object.keys(
  QUALITY_EXPORT_COLUMNS,
) as QualityExportGroup[];

/**
 * What a read is scoped to. Every MetricsProvider method takes one as its
 * first argument (on `query` it is the `account` and `repos` of the query), so
 * a method added without a scope does not compile and nothing injects scope by
 * rebinding methods.
 *
 * Both fields are required but may be `undefined`, which means "keep the
 * provider's own scope":
 * - `account`: an id for one account (sent to the task store and platform as
 *   `accountId`), `null` for all accounts (nothing sent), `undefined` to keep
 *   the provider's own account (public surface, no account middleware).
 * - `repos`: the repeatable `repo` filter. `undefined` means every repo the
 *   provider serves; on a repo-scoped provider a list can only narrow that
 *   scope.
 */
export interface Scope {
  readonly account: string | null | undefined;
  readonly repos: readonly string[] | undefined;
}

/** The provider's own account and repos: the public surface, and internal view hops. */
export const OWN_SCOPE: Scope = { account: undefined, repos: undefined };

/**
 * An account and deliberately no repo filter. Used by the reads that are not
 * repo-scoped: system crons, adherence, runs summary and the readiness
 * catalogue and summary (cron runs and the fleet roll-up carry no repo, and
 * system-cron reads use the service's own account-wide token). Providers
 * ignore `repos` on those methods.
 */
export function accountOnly(account: string | null | undefined): Scope {
  return { account, repos: undefined };
}

/** An account and a repo filter. */
export function scopeOf(
  account: string | null | undefined,
  repos: readonly string[] | undefined,
): Scope {
  return { account, repos };
}

/**
 * Read seam: every backend serves every query kind.
 *
 * Repo scoping (public mode, PPL-1.2) is a constructor-level concern, not a
 * query parameter — a repo-scoped provider is built once (see
 * TaskStoreProvider's `repo` ctor param) and narrows every read it answers. The
 * MetricQuery shape is therefore unchanged: handlers stay repo-agnostic and the
 * same code serves authenticated (all repos) and public (one repo) surfaces.
 */
export interface MetricsProvider {
  query(q: MetricQuery): Promise<MetricTable>;
  /**
   * System-cron work metrics (SCM-8.3). Optional: only the task-store-backed
   * provider implements it; the /metrics/system-crons route answers 501
   * otherwise.
   */
  systemCrons?(scope: Scope, range: QueryDateRange): Promise<SystemCronMetrics>;
  /**
   * Perfect-PR figures (Quality tab): headline, three parts, blank and
   * closed-without-merge counts, the strict figure and the weekly trend.
   * Optional: the /metrics/quality/perfect-pr route answers 501 otherwise.
   */
  perfectPr?(
    scope: Scope,
    range: QueryDateRange,
    groupBy?: PerfectPrGroupBy,
    opts?: PerfectPrOptions,
  ): Promise<PerfectPrMetrics>;
  /**
   * Stage-by-stage numbers (Quality tab) from the existing task-store lists.
   * Optional: the /metrics/quality/stages route answers 501 when a provider
   * lacks it.
   */
  stages?(scope: Scope, range: QueryDateRange): Promise<StageMetrics>;
  /**
   * Back-to-the-plan figures over `range` (metrics-quality-tab-5.10).
   * Optional: the /metrics/quality/plan route answers 501 otherwise.
   */
  backToThePlan?(scope: Scope, range: QueryDateRange): Promise<BackToThePlan>;
  /**
   * Rows behind one export group over `range`, read fresh (never from the read
   * cache) and yielded as they are read. Cells follow EXPORT_COLUMNS[group].
   * `account` is a single account id, or null/omitted for the provider's own
   * scope. Optional: the export routes answer 501 when a provider lacks it.
   */
  exportRows?(
    scope: Scope,
    group: ExportGroup | QualityExportGroup,
    range: QueryDateRange,
  ): AsyncIterable<CsvCell[]>;
  /**
   * Fleet agent-readiness roll-up (RDY-5.1), the task store's
   * GET /readiness/summary passed through. Optional: the
   * /metrics/readiness route answers 501 when a provider lacks it.
   */
  readiness?(
    scope: Scope,
    changeWindowDays?: number,
  ): Promise<ReadinessSummaryRecord>;
  /**
   * The static readiness catalogue (RDY-15.2), the task store's
   * GET /readiness/catalogue passed through. Optional: the
   * /metrics/readiness/catalogue route answers 501 when a provider lacks it.
   */
  readinessCatalogue?(scope: Scope): Promise<ReadinessCatalogueRecord>;
  /**
   * Review-pass summary by reviewer type (metrics-quality-tab 5.6), the task
   * store's GET /review-passes/summary passed through over `range`
   * (since inclusive, until exclusive). Optional: the
   * /metrics/quality/reviewers route answers 501 when a provider lacks it.
   */
  reviewPassSummary?(
    scope: Scope,
    range: QueryDateRange,
  ): Promise<ReviewPassSummaryRecord>;
  /**
   * Blocked work (Quality tab) over `range`: headline, categories with their
   * reason codes, weekly trend, top unnamed reason texts and the tasks waiting
   * on an earlier task now. `subjectKind` omitted means tasks and PR records.
   * Optional: the /metrics/quality/blocks route answers 501 when a provider
   * lacks it.
   */
  blockedWork?(
    scope: Scope,
    range: QueryDateRange,
    subjectKind?: BlockSubjectKind,
  ): Promise<BlockedWork>;
  /**
   * Sibling usefulness per repo over `range`: reviews with siblings offered or
   * opened, advisory findings and their verified share, advisory findings no
   * same-repo reviewer raised, and private-scan status counts and duration.
   * Optional: the /metrics/quality/sibling-usefulness route answers 501 when a
   * provider lacks it.
   */
  siblingUsefulness?(
    scope: Scope,
    range: QueryDateRange,
  ): Promise<SiblingUsefulnessMetrics>;
  /**
   * Adherence summary (metrics-quality-tab 5.8), the admin service's
   * GET /agents/all/cron-runs/adherence-summary passed through over `range`
   * for the account in scope. Throws AdminMetricsClientError when the admin
   * call fails. Optional: the /metrics/quality/adherence route answers 501
   * when a provider lacks it.
   */
  adherenceSummary?(
    scope: Scope,
    range: QueryDateRange,
  ): Promise<AdherenceSummary>;
  /**
   * Adherence per day or week bucket, the admin service's
   * GET /agents/all/cron-runs/adherence-trend over `range` for the account in
   * scope. Throws AdminMetricsClientError when the admin call fails. Optional:
   * the /metrics/quality/adherence/trend route answers 501 when absent.
   */
  adherenceTrend?(
    scope: Scope,
    range: QueryDateRange,
    opts: AdherenceReadFilters & { bucket?: "day" | "week" },
  ): Promise<AdherenceTrend>;
  /**
   * One command over `range` and a baseline (default: the equal-length period
   * before), the admin service's GET /agents/all/cron-runs/adherence-compare.
   */
  adherenceCompare?(
    scope: Scope,
    range: QueryDateRange,
    opts: AdherenceReadFilters & {
      baseline?: QueryDateRange;
      minRuns?: number;
    },
  ): Promise<AdherenceCompare>;
  /** Skipped-step rows (the skipped-steps CSV's), paged, from the admin service. */
  adherenceSkipped?(
    scope: Scope,
    range: QueryDateRange,
    opts: AdherenceReadFilters & { limit?: number; offset?: number },
  ): Promise<AdherenceSkipped>;
  /** Every run on one task or PR with its steps; `range` absent = all time. */
  adherenceItemRuns?(
    scope: Scope,
    range: QueryDateRange | undefined,
    opts: { itemId: string; command?: string },
  ): Promise<AdherenceItemRuns>;
  /**
   * Runs, cost, tokens and duration by command, agent and day, the admin
   * service's GET /agents/all/cron-runs/summary passed through over `range`
   * for the account in scope. Cron runs carry no repo, so there is no repo
   * argument. Throws AdminMetricsClientError when the admin call fails.
   * Optional: the /metrics/runs/summary route answers 501 when a provider
   * lacks it.
   */
  runsSummary?(scope: Scope, range: QueryDateRange): Promise<RunsSummary>;
}
