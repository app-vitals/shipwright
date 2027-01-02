/**
 * metrics/src/lib/task-store-client.ts
 * Slim read-only HTTP client for the Shipwright task-store service.
 *
 * The metrics TaskStoreProvider reads tasks + PR records from the task store to
 * compute the task-derived metric kinds. Mirrors the accounts-client.ts pattern:
 * a slim interface, inline record types (no Prisma import), and an
 * Http<Thing>Client that strips trailing slashes, sends Bearer auth, and throws
 * a typed error on non-2xx.
 *
 * Usage:
 *   const client = new HttpTaskStoreClient(taskStoreUrl, taskStoreToken);
 *   const tasks = await client.listTasks({ from, to });
 */

import type { components } from "../../../admin/src/coding/task-store-types.ts";

// ─── Record types derived from the generated task-store schema ───────────────
//
// TaskRecord/PrRecord are Pick<>'d from the OpenAPI-generated
// components["schemas"]["Task"] / ["PullRequest"] types (@app-vitals/agent-lib/
// task-store-types) rather than hand-rolled — the field list below is exactly
// the subset the metrics provider reads. The generated schema marks several
// of these fields as required (e.g. Task.status/createdAt,
// PullRequest.id/repo/reviewState/createdAt/...) because every row the *store*
// returns always has them; metrics code and its fixtures/tests, however,
// build partial literals (e.g. a PR fixture with no `id`), so each Pick is
// widened back to optional via `Partial<...>` for exactly the fields that
// need it — preserving the same shape metrics has always read.

type TaskSchema = components["schemas"]["Task"];
type PullRequestSchema = components["schemas"]["PullRequest"];
type ReviewFindingSchema = components["schemas"]["ReviewFinding"];
type BlockSummarySchema = components["schemas"]["BlockSummaryResponse"];

/** Fields required on the generated Task schema that TaskRecord treats as optional. */
type TaskOptionalOverrides = Pick<TaskSchema, "createdAt">;

/**
 * Slim Task record — only the fields the metrics provider reads. Terminal /
 * completed statuses are `merged | done | deployed | released`; `blocked` is
 * blocked; `in_progress | pr_open | approved` are mid-flight.
 */
export type TaskRecord = Pick<
  TaskSchema,
  | "id"
  | "status"
  | "session"
  | "layer"
  | "repo"
  | "hours"
  | "complexity"
  | "startedAt"
  | "completedAt"
  | "mergedAt"
  | "deployedAt"
  | "prCreatedAt"
  | "ciFixAttempts"
  | "simplifyTotal"
  | "model"
  | "effortLevel"
  | "coverageDelta"
  | "simplifyDry"
  | "simplifyDeadCode"
  | "simplifyNaming"
  | "simplifyComplexity"
  | "simplifyConsistency"
  | "pr"
  | "source"
  | "originKind"
  | "originRef"
> &
  Partial<TaskOptionalOverrides>;

/** Fields required on the generated PullRequest schema that PrRecord treats as optional. */
type PrOptionalOverrides = Pick<
  PullRequestSchema,
  | "id"
  | "repo"
  | "reviewState"
  | "createdAt"
  | "reviewCycles"
  | "patchCycles"
  | "prNumber"
  | "state"
  | "origin"
  | "authorLogin"
  | "headRef"
  | "title"
>;

/**
 * Slim PR record — drives review-derived metrics. `reviewState` takes the live
 * task-store values `approved | posted | pending`. `reviewCycles`/`patchCycles` drive the
 * clean-first-review metric (merged shipwright PRs with `reviewCycles >= 1`;
 * clean means `patchCycles = 0`). `state`
 * (`open | merged | closed`) and `origin` (POM-1.1's `shipwright | ci |
 * dependency_bot | human | unknown | null`) drive the merged-PRs-by-repo
 * metric (POM-2.1); `authorLogin`/`headRef`/`title` are carried through for
 * completeness but not currently read by any provider query. `commitCount`/
 * `commitsDocsRefresh`/`commitsReviewPatch`/`commitsCiFix`/
 * `commitsImplementation` (CPP-1.1's census-sweep-only columns) drive the
 * merged-PRs-by-repo commits-per-PR aggregation (CPP-1.3).
 */
export type PrRecord = Pick<PullRequestSchema, "mergedAt"> &
  Partial<
    PrOptionalOverrides &
      Pick<
        PullRequestSchema,
        | "prCreatedAt"
        | "commitCount"
        | "commitsDocsRefresh"
        | "commitsReviewPatch"
        | "commitsCiFix"
        | "commitsImplementation"
      >
  >;

// ─── Projection field lists ──────────────────────────────────────────────────
//
// The window reads request exactly the keys of TaskRecord/PrRecord via the task
// store's `?fields=` projection. Each object below is checked with `satisfies
// Record<keyof ...>`, so adding a key to the record type without listing it
// here (or listing an unknown key) is a compile error; the field list is
// derived from the object's keys.

const TASK_RECORD_KEYS = {
  id: true,
  status: true,
  session: true,
  layer: true,
  repo: true,
  hours: true,
  complexity: true,
  startedAt: true,
  completedAt: true,
  mergedAt: true,
  deployedAt: true,
  prCreatedAt: true,
  ciFixAttempts: true,
  simplifyTotal: true,
  model: true,
  effortLevel: true,
  coverageDelta: true,
  simplifyDry: true,
  simplifyDeadCode: true,
  simplifyNaming: true,
  simplifyComplexity: true,
  simplifyConsistency: true,
  pr: true,
  source: true,
  originKind: true,
  originRef: true,
  createdAt: true,
} satisfies Record<keyof TaskRecord, true>;

const PR_RECORD_KEYS = {
  id: true,
  repo: true,
  reviewState: true,
  createdAt: true,
  mergedAt: true,
  reviewCycles: true,
  patchCycles: true,
  prNumber: true,
  state: true,
  origin: true,
  authorLogin: true,
  headRef: true,
  title: true,
  prCreatedAt: true,
  commitCount: true,
  commitsDocsRefresh: true,
  commitsReviewPatch: true,
  commitsCiFix: true,
  commitsImplementation: true,
} satisfies Record<keyof PrRecord, true>;

// Export reads carry their own field list so the dashboard projections above
// do not grow: exports need the human-readable `title`, which no metric reads.
export type ExportTaskRecord = Pick<
  TaskSchema,
  | "id"
  | "title"
  | "status"
  | "repo"
  | "session"
  | "layer"
  | "hours"
  | "complexity"
  | "pr"
  | "model"
  | "createdAt"
  | "startedAt"
  | "completedAt"
  | "mergedAt"
  | "deployedAt"
  | "prCreatedAt"
  | "ciFixAttempts"
  | "source"
  | "originKind"
  | "originRef"
  | "planDocumentId"
  | "specDocumentId"
> & {
  /**
   * Added with the plugin stamp, so the generated schema may lag it. Null or
   * absent on tasks handed off by older plugins; blank in the CSV.
   */
  pluginVersion?: string | null;
};

const EXPORT_TASK_KEYS = {
  id: true,
  title: true,
  status: true,
  repo: true,
  session: true,
  layer: true,
  hours: true,
  complexity: true,
  pr: true,
  model: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  mergedAt: true,
  deployedAt: true,
  prCreatedAt: true,
  ciFixAttempts: true,
  source: true,
  originKind: true,
  originRef: true,
  planDocumentId: true,
  specDocumentId: true,
  pluginVersion: true,
} satisfies Record<keyof ExportTaskRecord, true>;

/** Every ExportTaskRecord key — the `fields` for export task reads. */
export const EXPORT_TASK_FIELDS = Object.keys(
  EXPORT_TASK_KEYS,
) as (keyof typeof EXPORT_TASK_KEYS)[];

// ─── Stage reads (Quality tab, stage by stage) ───────────────────────────────
//
// The stage route reads tasks created in the range and PRs with their own field
// lists: the windowed task read lacks the plan, spec, cancelled and blocked
// fields, and the windowed PR read lacks the review/merge-ready timestamps and
// the CI-failure counter. Each list is one paged request series, never one
// request per task or per PR.

export type StageTaskRecord = Pick<TaskSchema, "id" | "status" | "createdAt"> &
  Partial<
    Pick<
      TaskSchema,
      | "repo"
      | "kind"
      | "ciFixAttempts"
      | "specDocumentId"
      | "planDocumentId"
      | "blockedAt"
      | "cancelledAt"
    >
  >;

const STAGE_TASK_KEYS = {
  id: true,
  status: true,
  createdAt: true,
  repo: true,
  kind: true,
  ciFixAttempts: true,
  specDocumentId: true,
  planDocumentId: true,
  blockedAt: true,
  cancelledAt: true,
} satisfies Record<keyof StageTaskRecord, true>;

/** Every StageTaskRecord key — the `fields` for the stage task read. */
export const STAGE_TASK_FIELDS = Object.keys(
  STAGE_TASK_KEYS,
) as (keyof typeof STAGE_TASK_KEYS)[];

export type StagePrRecord = Pick<
  PullRequestSchema,
  "id" | "repo" | "prNumber" | "state" | "createdAt" | "mergedAt"
> &
  Partial<
    Pick<
      PullRequestSchema,
      | "origin"
      | "reviewCycles"
      | "patchCycles"
      | "reviewedAt"
      | "readyForReviewAt"
      | "readyForMergeAt"
      | "verdictReview"
      | "consecutiveCiFailureCount"
      | "lastAutoBlockedAt"
    >
  >;

const STAGE_PR_KEYS = {
  id: true,
  repo: true,
  prNumber: true,
  state: true,
  origin: true,
  createdAt: true,
  mergedAt: true,
  reviewCycles: true,
  patchCycles: true,
  reviewedAt: true,
  readyForReviewAt: true,
  readyForMergeAt: true,
  verdictReview: true,
  consecutiveCiFailureCount: true,
  lastAutoBlockedAt: true,
} satisfies Record<keyof StagePrRecord, true>;

/** Every StagePrRecord key — the `fields` for the stage PR read. */
export const STAGE_PR_FIELDS = Object.keys(
  STAGE_PR_KEYS,
) as (keyof typeof STAGE_PR_KEYS)[];

// ─── Perfect-PR read (Quality tab) ───────────────────────────────────────────
//
// The perfect-PR route reads PRs with its own field list (the verdict, its
// evaluation time and the derived strictPerfect), so the windowed PR read the
// Operations tab uses gains no fields.

export type QualityPrRecord = Pick<
  PullRequestSchema,
  "id" | "repo" | "prNumber" | "state"
> &
  Partial<
    Pick<
      PullRequestSchema,
      | "origin"
      | "createdAt"
      | "mergedAt"
      | "verdictOutcome"
      | "verdictCommits"
      | "verdictCi"
      | "verdictReview"
      | "verdictEvaluatedAt"
      | "strictPerfect"
    >
  >;

const QUALITY_PR_KEYS = {
  id: true,
  repo: true,
  prNumber: true,
  state: true,
  origin: true,
  createdAt: true,
  mergedAt: true,
  verdictOutcome: true,
  verdictCommits: true,
  verdictCi: true,
  verdictReview: true,
  verdictEvaluatedAt: true,
  strictPerfect: true,
} satisfies Record<keyof QualityPrRecord, true>;

/** Every QualityPrRecord key — the `fields` for the perfect-PR read. */
export const QUALITY_PR_FIELDS = Object.keys(
  QUALITY_PR_KEYS,
) as (keyof typeof QUALITY_PR_KEYS)[];

// ─── Perfect-PR export read (Quality tab export) ─────────────────────────────
//
// The export reads PRs a page at a time with the quality fields plus the
// columns only the file shows; the dashboard reads gain no fields.

export type ExportPrRecord = QualityPrRecord &
  Partial<
    Pick<
      PullRequestSchema,
      | "title"
      | "commitsAtOpen"
      | "commitsAtMerge"
      | "reviewCycles"
      | "patchCycles"
      | "verdictMissedParts"
    >
  > & {
    /**
     * Added with the plugin stamp, so the generated schema may lag it. Null or
     * absent on PRs no patch cycle stamped; blank in the CSV.
     */
    patchPluginVersion?: string | null;
  };

const EXPORT_PR_KEYS = {
  ...QUALITY_PR_KEYS,
  title: true,
  commitsAtOpen: true,
  commitsAtMerge: true,
  reviewCycles: true,
  patchCycles: true,
  verdictMissedParts: true,
  patchPluginVersion: true,
} satisfies Record<keyof ExportPrRecord, true>;

/** Every ExportPrRecord key — the `fields` for the perfect-PR export read. */
export const EXPORT_PR_FIELDS = Object.keys(
  EXPORT_PR_KEYS,
) as (keyof typeof EXPORT_PR_KEYS)[];

// ─── Block-episode reads (Quality tab: blocked work) ─────────────────────────

type BlockEpisodeSchema = components["schemas"]["BlockEpisode"];
/** Fields an older task store does not send. */
type ArrivalFields = "reasonSource" | "startedMethod";

/** One episode of GET /block-episodes. */
export type BlockEpisodeRecord = Omit<BlockEpisodeSchema, ArrivalFields> &
  Partial<Pick<BlockEpisodeSchema, ArrivalFields>>;

/** One group of the summary; `key` is a category or a reason code. */
export type BlockGroupRecord = components["schemas"]["BlockSummaryGroup"];

/**
 * GET /block-episodes/summary. A task store older than `reasonSources` sends
 * none.
 */
export type BlockSummaryRecord = Omit<BlockSummarySchema, "reasonSources"> &
  Partial<Pick<BlockSummarySchema, "reasonSources">>;

export type BlockSubjectKind = BlockEpisodeRecord["subjectKind"];

/** Episodes started in [from, to] (both inclusive). */
export interface BlockEpisodeQuery extends AccountScope {
  repo?: RepoScope;
  subjectKind?: BlockSubjectKind;
  from?: string;
  to?: string;
}

// ─── Reviewer findings export read (Quality tab export) ──────────────────────

/**
 * A review finding as GET /review-findings serves it. It carries the PR's
 * record id (`prRecordId`), not its number: the export resolves the number
 * from the PR pages.
 */
export type ReviewFindingRecord = Pick<
  ReviewFindingSchema,
  | "id"
  | "prRecordId"
  | "repo"
  | "passKey"
  | "reviewers"
  | "verification"
  | "posted"
  | "file"
  | "line"
  | "title"
  | "createdAt"
> & {
  /**
   * Added after the first findings were stored, so the generated schema may
   * not carry them yet; older rows read back null or absent. Blank in the CSV.
   */
  severity?: string | null;
  category?: string | null;
  confidence?: number | string | null;
  criteriaCoverage?: string | null;
  /** Added with the derived outcome; absent from older stores. Blank in the CSV. */
  threadId?: string | null;
  outcome?: string | null;
};

/**
 * One review pass of a PR as GET /prs/:id/review-passes serves it, narrowed to
 * the fields the findings export reads. The version is pass level: every
 * finding of the pass carries it. Null or absent on passes recorded before the
 * stamp existed; blank in the CSV.
 */
export interface ReviewPassVersionRecord {
  passKey: string;
  pluginVersion?: string | null;
}

/** A registered spec document (GET /documents?kind=spec) — what the stage route reads. */
export interface SpecDocumentRecord {
  id: string;
  createdAt: string;
  repo?: string | null;
  accountId?: string;
}

/** Every TaskRecord key, in declaration order — the `fields` for task reads. */
export const TASK_RECORD_FIELDS = Object.keys(
  TASK_RECORD_KEYS,
) as (keyof typeof TASK_RECORD_KEYS)[];

/** Every PrRecord key, in declaration order — the `fields` for PR reads. */
export const PR_RECORD_FIELDS = Object.keys(
  PR_RECORD_KEYS,
) as (keyof typeof PR_RECORD_KEYS)[];

/** Keep only `fields` on each row (what the store's `?fields=` returns). */
export function projectRows<T extends object>(
  rows: readonly T[],
  fields: readonly string[],
): T[] {
  return rows.map((row) => {
    const src = row as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const f of fields) if (f in src) out[f] = src[f];
    return out as T;
  });
}

// Back-to-the-plan reads carry their own field lists too: the plan route needs
// the plan and spec links and the planned model, which no dashboard metric
// reads, and the verdict fields of the PR rows its tasks join to.

type PlanDocumentSchema = components["schemas"]["PlanDocument"];

/** Task fields the back-to-the-plan route reads (own list, see above). */
export type PlanTaskRecord = Pick<
  TaskSchema,
  | "id"
  | "status"
  | "session"
  | "repo"
  | "complexity"
  | "model"
  | "pr"
  | "planDocumentId"
  | "specDocumentId"
  | "originKind"
  | "startedAt"
  | "completedAt"
  | "mergedAt"
> &
  Partial<TaskOptionalOverrides>;

const PLAN_TASK_KEYS = {
  id: true,
  status: true,
  session: true,
  repo: true,
  complexity: true,
  model: true,
  pr: true,
  planDocumentId: true,
  specDocumentId: true,
  originKind: true,
  startedAt: true,
  completedAt: true,
  mergedAt: true,
  createdAt: true,
} satisfies Record<keyof PlanTaskRecord, true>;

/** Every PlanTaskRecord key — the `fields` for the plan route's task read. */
export const PLAN_TASK_FIELDS = Object.keys(
  PLAN_TASK_KEYS,
) as (keyof typeof PLAN_TASK_KEYS)[];

/** PR fields the plan route joins on: the key and the quality verdict. */
export type VerdictPrRecord = Partial<
  Pick<
    PullRequestSchema,
    | "repo"
    | "prNumber"
    | "verdictOutcome"
    | "verdictCommits"
    | "verdictCi"
    | "verdictReview"
  >
>;

const VERDICT_PR_KEYS = {
  repo: true,
  prNumber: true,
  verdictOutcome: true,
  verdictCommits: true,
  verdictCi: true,
  verdictReview: true,
} satisfies Record<keyof VerdictPrRecord, true>;

/** Every VerdictPrRecord key — the `fields` for the plan route's PR read. */
export const VERDICT_PR_FIELDS = Object.keys(
  VERDICT_PR_KEYS,
) as (keyof typeof VERDICT_PR_KEYS)[];

/** One plan document (GET /documents?kind=plan): the stamp and its session. */
export type PlanDocumentRecord = Pick<
  PlanDocumentSchema,
  "id" | "session" | "kind"
> &
  Partial<Pick<PlanDocumentSchema, "pluginVersion" | "model" | "ranBy">>;

/**
 * Slim coverage snapshot record (CVT-3.1) — only the fields the metrics
 * coverage query reads from GET /coverage-snapshots[/latest]. The percentages
 * are computed server-side; `branchesPct`/`functionsPct` are null when the
 * reporter supplied no branch/function counts.
 */
export interface CoverageSnapshotRecord {
  repo: string;
  commitSha: string;
  linesPct: number;
  branchesPct: number | null;
  functionsPct: number | null;
  measuredAt: string;
  /** Raw counts; present on the live store's snapshots, read by the export. */
  linesCovered?: number;
  linesTotal?: number;
  branchesCovered?: number | null;
  branchesTotal?: number | null;
  functionsCovered?: number | null;
  functionsTotal?: number | null;
}

/**
 * One waiting session (GET /sessions?state=waiting) — only what the Operations
 * headline reads. `waitingTasks` are the session's tasks waiting on a person.
 * Session-scoped: waiting tasks with no session are not on this list.
 */
export interface WaitingSessionRecord {
  id?: string;
  accountId?: string;
  state?: string;
  waitingTasks: Array<{ id: string; kind: string; title?: string }>;
}

/**
 * Fleet readiness roll-up (RDY-5.1) — the response of the task store's
 * GET /readiness/summary (RDY-4.1), passed through unchanged. `ownerRunning`
 * is computed server-side; `percentAtOrAboveFloor` is null with no fresh repo.
 */
export interface ReadinessFailingCheck {
  id: string;
  level: number;
  owner: string;
  ownerRunning: boolean;
  /** Catalogue title; the check id when the check is not in the catalogue. */
  title: string;
  /** Reason recorded on the snapshot check; null when none was recorded. */
  reason: string | null;
}

/** One owning system cron's status inputs for a repo (RDY-15.1). */
export interface ReadinessRepoCron {
  cron: string;
  level: number;
  /** Level now minus the level at the window start; null when unknown. */
  levelChange: number | null;
  /** `disabled`, `out_of_scope`, or null when the cron runs for the repo. */
  cronOff: "disabled" | "out_of_scope" | null;
  failingAtNextLevel: boolean;
  openTasks: number;
  waitingTasks: number;
  session: string | null;
}

/**
 * One reviewer type's row of the task store's GET /review-passes/summary
 * (metrics-quality-tab 4.3), passed through unchanged.
 */
export interface ReviewerSummaryRecord {
  reviewerType: string;
  passes: number;
  returned: number;
  survived: number;
  posted: number;
  caughtAlone: number;
  alsoRaised: number;
}

export interface ReviewPassSummaryRecord {
  reviewers: ReviewerSummaryRecord[];
}

/** Query of GET /review-passes/summary: `since` inclusive, `until` exclusive. */
export interface ReviewPassSummaryQuery extends AccountScope {
  repo?: string;
  since?: string;
  until?: string;
}

/**
 * One reviewer row of the task store's GET /review-passes/sibling-usage:
 * pass-level sibling usage plus the siblings this reviewer opened. Pass-level
 * numbers and repo names only, no text.
 */
export interface SiblingUsageRecord {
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
  createdAt: string;
}

/**
 * The fields of an advisory finding from GET /review-findings/advisory-siblings
 * that the sibling usefulness figures use. The store returns more (never
 * `originalText`); the figures read none of the finding's text.
 */
export interface AdvisorySiblingFindingRecord {
  id: string;
  prRecordId: string;
  passKey: string;
  repo: string;
  reviewers: string[];
  verification: string;
  siblingsRelied: string[];
  createdAt: string;
}

/** Range of the sibling reads: `from` inclusive, `to` exclusive. */
export interface SiblingUsageQuery extends AccountScope {
  repo?: RepoScope;
  from: string;
  to: string;
}

/** One (checkName, status) count of GET /verification-checks/summary. */
export interface VerificationCheckSummaryRow {
  checkName: string;
  status: "ran_passed" | "ran_failed" | "skipped" | "timed_out";
  count: number;
}

export interface VerificationCheckSummaryRecord {
  from: string;
  to: string;
  checks: VerificationCheckSummaryRow[];
}

/** GET /task-summaries/edited-after-planning: one count. */
export interface EditedAfterPlanningRecord {
  editedAfterPlanning: number;
}

/** Query of GET /task-summaries/edited-after-planning: `from` and `to` ISO, `to` inclusive. */
export interface EditedAfterPlanningQuery extends AccountScope {
  repo?: string;
  /** Count only the tasks stamped with this plan document. */
  planDocumentId?: string;
  from: string;
  to: string;
}

/** Query of GET /verification-checks/summary: `from` inclusive, `to` exclusive. */
export interface VerificationCheckSummaryQuery extends AccountScope {
  from: string;
  to: string;
}

/** The change windows (days) GET /readiness/summary accepts. */
export const READINESS_CHANGE_WINDOWS = [1, 7, 30, 90] as const;
export type ReadinessChangeWindow = (typeof READINESS_CHANGE_WINDOWS)[number];
export const DEFAULT_READINESS_CHANGE_WINDOW: ReadinessChangeWindow = 30;

export interface ReadinessRepoRecord {
  repo: string;
  level: number;
  failingChecks: ReadinessFailingCheck[];
  scoredAt: string;
  stale: boolean;
  /** Catalogue version of the latest snapshot; null when unrecorded. */
  catalogueVersion: number | null;
  /** True when the latest snapshot is from an older catalogue and awaits a re-score. */
  rescorePending: boolean;
  /** Level (0-5) per system cron id; null for a stale repo. */
  cronLevels: Record<string, number> | null;
  /** Level change over the change window; null when unknown or stale. */
  levelChange: number | null;
  /** True when at least one owning system cron is enabled and covers the repo. */
  anyOwnerRunning: boolean;
  /** One entry per owning cron; empty when the repo is stale. */
  crons: ReadinessRepoCron[];
}

export interface ReadinessTrendPoint {
  weekStart: string;
  weekEnd: string;
  percentAtOrAboveFloor: number | null;
  repoCount: number;
  /** Distinct catalogue versions among the bucket's snapshots, ascending. */
  catalogueVersions: number[];
  /** True when the bucket includes an older-catalogue snapshot. */
  catalogueChange: boolean;
}

export interface ReadinessSummaryRecord {
  /** The change window (days) used for every `levelChange`. */
  changeWindowDays: number;
  percentAtOrAboveFloor: number | null;
  repoCount: number;
  staleCount: number;
  /** Repos whose latest snapshot is from an older catalogue (subset of stale). */
  rescorePendingCount: number;
  levelDistribution: Record<string, number>;
  repos: ReadinessRepoRecord[];
  trend: ReadinessTrendPoint[];
}

/**
 * The task store's GET /readiness/catalogue body (RDY-13.2), passed through
 * unchanged. Identical for every token and account.
 */
export interface ReadinessCatalogueRecord {
  version: number;
  levels: Array<{ level: number; question: string }>;
  checks: Array<{ id: string; title: string; level: number; owner: string }>;
  systemCrons: Array<{ id: string; summary: string; docsAnchor: string }>;
  owners: Array<{
    id: string;
    joinsAt: number;
    levels: Array<{
      level: number;
      description: string;
      docsAnchor: string;
      notYet: boolean;
    }>;
  }>;
}

/**
 * Slim system-cron definition (GET /system-crons, admin-only) — the registry
 * the system-cron metrics list one row per.
 */
export interface SystemCronRecord {
  id: string;
  accountId: string;
  name: string;
  schedule: string;
  enabled: boolean;
}

/**
 * Account scope for a task-store read. `accountId` is sent as `?accountId=`
 * when a single account is selected; omitted means all accounts (the metrics
 * service's admin token is unrestricted).
 */
export interface AccountScope {
  accountId?: string;
}

/** Filters for the cron-task read: originKind=cron + originRef + createdAt range. */
export interface CronTaskQuery {
  /** Single-account scope sent as `?accountId=`; omitted = all accounts. */
  accountId?: string;
  /** SystemCronDefinition id (Task.originRef). */
  originRef: string;
  /** Inclusive ISO lower bound on Task.createdAt. */
  createdFrom: string;
  /** Inclusive ISO upper bound on Task.createdAt. */
  createdTo: string;
}

// ─── Error type ───────────────────────────────────────────────────────────────

export class TaskStoreClientError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(`[${statusCode}] ${message}`);
    this.name = "TaskStoreClientError";
  }
}

// ─── Slim interface ───────────────────────────────────────────────────────────

export interface TaskStoreClient {
  listTasks(params: {
    from?: string;
    to?: string;
    status?: string;
    repo?: RepoScope;
    accountId?: string;
  }): Promise<TaskRecord[]>;
  listPrs(params: {
    from?: string;
    to?: string;
    reviewState?: string;
    repo?: RepoScope;
    state?: string;
    accountId?: string;
  }): Promise<PrRecord[]>;
  /**
   * Every registered system-cron definition (GET /system-crons). Needs a
   * token with account-wide visibility (an admin token): agent tokens are
   * rejected, and scoped tokens see only a slice of the tasks.
   */
  listSystemCrons(params?: AccountScope): Promise<SystemCronRecord[]>;
  /**
   * Cron-origin tasks (GET /tasks?originKind=cron&originRef=&createdFrom=
   * &createdTo=), every page. Filtered server-side on createdAt, so — unlike
   * listTasks — no anchor-based client windowing is applied.
   */
  listCronTasks(query: CronTaskQuery): Promise<TaskRecord[]>;
  /**
   * PRs updated at/after `since` (GET /prs?updatedSince=), every page, with no
   * anchor-based client windowing — the caller joins them to tasks by
   * repo + prNumber.
   */
  listPrsUpdatedSince(
    since: string,
    params?: AccountScope & {
      /** Exclusive ISO upper bound on updatedAt (`updatedBefore`). */
      until?: string;
    },
  ): Promise<PrRecord[]>;
  /**
   * Tasks in [from, to] with the plan route's own field list (plan and spec
   * ids, planned model), every page, windowed like listTasks.
   */
  listPlanTasks(params: {
    from?: string;
    to?: string;
    repo?: RepoScope;
    accountId?: string;
  }): Promise<PlanTaskRecord[]>;
  /**
   * Every PR with only its join key and verdict fields, every page and no
   * window: a task in range can sit on a PR last touched long before it.
   */
  listVerdictPrs(params?: AccountScope): Promise<VerdictPrRecord[]>;
  /**
   * Plan documents (GET /documents?kind=plan). The route is unpaged and has
   * no date filter, so it is one request, never a cursor walk.
   */
  listPlanDocuments(params?: AccountScope): Promise<PlanDocumentRecord[]>;
  /**
   * Export read of tasks, one store page at a time and never cached. The
   * caller filters by window and status.
   */
  exportTaskPages(params?: AccountScope): AsyncIterable<ExportTaskRecord[]>;
  /**
   * Export read of PRs: one store page at a time (cursor-walked), export field
   * list, never a cached read. `updatedSince` is a coarse pre-filter; the
   * caller applies the exact window.
   */
  exportPrPages(params?: {
    repo?: string;
    accountId?: string;
    updatedSince?: string;
  }): AsyncIterable<ExportPrRecord[]>;
  /**
   * Export read of review findings: one store page at a time (cursor-walked),
   * oldest first, never a cached read. `from` is inclusive and `to` exclusive
   * (the store's `createdAt` window).
   */
  exportReviewFindingPages(params?: {
    repo?: string;
    accountId?: string;
    from?: string;
    to?: string;
  }): AsyncIterable<ReviewFindingRecord[]>;
  /**
   * The review passes a PR holds, for the findings export's plugin_version
   * (GET /prs/:id/review-passes). Optional: only the HTTP client and the
   * recorded double implement it; without it the column stays blank.
   */
  reviewPassVersions?(params: {
    prRecordId: string;
    accountId?: string;
  }): Promise<ReviewPassVersionRecord[]>;
  /** Newest snapshot per repo (GET /coverage-snapshots/latest). */
  listLatestCoverage(params: {
    repo?: RepoScope;
    accountId?: string;
  }): Promise<CoverageSnapshotRecord[]>;
  /**
   * Snapshot history, newest first (GET /coverage-snapshots). With `limit`
   * only that many are returned (one page); without it every page is walked.
   */
  listCoverageHistory(params: {
    repo?: RepoScope;
    since?: string;
    limit?: number;
    accountId?: string;
  }): Promise<CoverageSnapshotRecord[]>;
  /** Sessions waiting on a person (GET /sessions?state=waiting), every page. */
  listWaitingSessions(params?: AccountScope): Promise<WaitingSessionRecord[]>;
  /**
   * Tasks created in [from, to] (GET /tasks?kind=&createdFrom=&createdTo=),
   * every page, with the stage field list. Filtered server-side on createdAt.
   */
  listStageTasks(params: {
    from: string;
    to: string;
    repo?: RepoScope;
    accountId?: string;
  }): Promise<StageTaskRecord[]>;
  /**
   * PRs for the stage numbers (GET /prs, every page, stage field list), with
   * the same anchor windowing as listPrs.
   */
  listStagePrs(params: {
    from?: string;
    to?: string;
    repo?: RepoScope;
    accountId?: string;
  }): Promise<StagePrRecord[]>;
  /**
   * PRs whose verdict places them in [from, to] (GET /prs, every page, quality
   * field list): merged PRs by merge time, closed-without-merge by the
   * verdict's evaluation time.
   */
  listQualityPrs(params: {
    from: string;
    to: string;
    repo?: RepoScope;
    accountId?: string;
    /** Columns read beyond QUALITY_PR_FIELDS (per-account split, missed list). */
    extraFields?: readonly string[];
  }): Promise<QualityPrRecord[]>;
  /** Registered specs (GET /documents?kind=spec), one request. */
  listSpecs(params?: AccountScope): Promise<SpecDocumentRecord[]>;
  /** Fleet readiness roll-up (GET /readiness/summary). */
  getReadinessSummary(
    params?: AccountScope & { changeWindowDays?: number },
  ): Promise<ReadinessSummaryRecord>;
  /** Static readiness catalogue (GET /readiness/catalogue). */
  getReadinessCatalogue(): Promise<ReadinessCatalogueRecord>;
  /** Review-pass summary by reviewer type (GET /review-passes/summary). */
  getReviewPassSummary(
    params?: ReviewPassSummaryQuery,
  ): Promise<ReviewPassSummaryRecord>;
  /** Per-reviewer sibling usage of review passes in a range (GET /review-passes/sibling-usage), every page. */
  listSiblingUsage(params: SiblingUsageQuery): Promise<SiblingUsageRecord[]>;
  /** Advisory sibling findings created in a range (GET /review-findings/advisory-siblings), every page. */
  listAdvisorySiblingFindings(
    params: SiblingUsageQuery,
  ): Promise<AdvisorySiblingFindingRecord[]>;
  /** Block episodes summarised (GET /block-episodes/summary). */
  getBlockSummary(params: BlockEpisodeQuery): Promise<BlockSummaryRecord>;
  /**
   * Block episodes (GET /block-episodes), newest first per repo, one page per
   * yield, every page, read fresh.
   */
  listBlockEpisodePages(
    params: BlockEpisodeQuery & { reasonCode?: string },
  ): AsyncIterable<BlockEpisodeRecord[]>;
  /**
   * Tasks waiting on an earlier task right now (GET /blocked-summary's waiting
   * split). Waiting is not blocked, and has no range.
   */
  getWaitingOnDependencyCount(
    params: AccountScope & { repo?: RepoScope },
  ): Promise<number>;
  /** Verification checks counted by check name and status (GET /verification-checks/summary). */
  getVerificationCheckSummary(
    params: VerificationCheckSummaryQuery,
  ): Promise<VerificationCheckSummaryRecord>;
  /** Edited-after-planning count (GET /task-summaries/edited-after-planning). */
  getEditedAfterPlanning(
    params: EditedAfterPlanningQuery,
  ): Promise<EditedAfterPlanningRecord>;
}

// ─── Window filtering ─────────────────────────────────────────────────────────
//
// The live HTTP client sends the window to the store (`anchorFrom`/`anchorTo`,
// `verdictFrom`/`verdictTo`, `createdFrom`/`createdTo`, `since`/`until`) and the
// repo scope as repeated `repo` params, so it does not re-filter rows. These
// helpers remain the single source of truth for the recorded test double and
// the providers' in-memory windowing.

/** Pick the timestamp a task is "anchored" to for window filtering. */
export function taskAnchor(t: TaskRecord): string | null {
  return t.completedAt ?? t.mergedAt ?? t.startedAt ?? t.createdAt ?? null;
}

/**
 * When the PR was opened on GitHub: the PR's `prCreatedAt` when known, else the
 * task-store record's `createdAt` (first recorded, which can lag the real open).
 */
export function prOpenedAt(
  p: Pick<PrRecord, "prCreatedAt" | "createdAt">,
): string | null {
  return p.prCreatedAt ?? p.createdAt ?? null;
}

/** Pick the timestamp a PR is "anchored" to for window filtering. */
export function prAnchor(p: PrRecord): string | null {
  return p.mergedAt ?? p.createdAt ?? null;
}

/**
 * True when a record belongs to `repo`. When `repo` is undefined the filter is
 * a no-op (every record matches). Records whose own `repo` is null/absent never
 * match a non-empty `repo` filter — public scoping must not leak un-attributed
 * rows. Shared by the live HTTP client and the recorded test double so both
 * paths scope identically.
 */
export function matchesRepo(
  recordRepo: string | null | undefined,
  repo: RepoScope | undefined,
): boolean {
  if (repo === undefined || repo === "") return true;
  if (typeof repo !== "string")
    return !!recordRepo && repo.includes(recordRepo);
  return recordRepo === repo;
}

/**
 * A repo scope: one `org/repo`, or several (the repeatable `repo` filter). An
 * empty list matches no record.
 */
export type RepoScope = string | readonly string[];

/**
 * Documented fallback, not a re-filter of server-filtered reads: the coverage
 * history, sibling-usage and advisory-sibling routes take a single `repo`
 * only, so a scope of several repos is sent unscoped (see serverRepo) and
 * narrowed here. A single repo was sent to the store, which already filtered,
 * so its rows pass untouched. Remove once those routes accept repeatable repo.
 */
export function keepRepoScope<T extends { repo?: string | null }>(
  rows: T[],
  repo: RepoScope | undefined,
): T[] {
  if (repo === undefined || typeof repo === "string" || repo.length === 1) {
    return rows;
  }
  return rows.filter((r) => matchesRepo(r.repo, repo));
}

/**
 * The repo to send to the store as its single-repo filter: the repo itself, or
 * the only one of a one-element list. A scope of several repos is not sent (the
 * store filters one repo at a time); the caller's own matchesRepo pass narrows.
 */
export function serverRepo(repo: RepoScope | undefined): string | undefined {
  if (typeof repo === "string" || repo === undefined) return repo;
  return repo.length === 1 ? repo[0] : undefined;
}

/** An empty repo list matches no record, so no request is needed. */
function isEmptyScope(repo: RepoScope | undefined): boolean {
  return typeof repo !== "string" && repo !== undefined && repo.length === 0;
}

/**
 * True when `iso` falls inside the [from, to] window. A row with no anchor
 * timestamp is kept only when the window is fully open (no from and no to).
 */
export function inWindow(
  iso: string | null | undefined,
  params: { from?: string; to?: string },
): boolean {
  if (!iso) return params.from === undefined && params.to === undefined;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return false;
  if (params.from !== undefined && t < new Date(params.from).getTime())
    return false;
  if (params.to !== undefined && t > new Date(params.to).getTime())
    return false;
  return true;
}

// ─── HTTP implementation ──────────────────────────────────────────────────────

/** Page size requested per projected list call (the store's projected max). */
export const PAGE_LIMIT = 1000;

/**
 * Envelope shape returned by the paginated `/tasks` and `/prs` list routes,
 * which follow the keyset contract: `nextCursor` is an opaque string passed
 * back as `?cursor=`, and null on the last page. The data array itself lives under a route-specific key (`tasks` or `prs`), typed
 * generically over `T` since fetchAllPages is shared by both routes.
 */
type PageEnvelope<T> = {
  /** Opaque keyset cursor for the next page; null on the last page. */
  nextCursor?: string | null;
  tasks?: T[];
  prs?: T[];
  snapshots?: T[];
  sessions?: T[];
  findings?: T[];
  rows?: T[];
};

/** Minimal `fetch` shape — injectable so the client is testable without
 * overriding any global (Bun shares the test process). Defaults to the
 * platform `fetch`. */
export type FetchLike = (
  input: string,
  init?: { headers?: Record<string, string> },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>;

export class HttpTaskStoreClient implements TaskStoreClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  /**
   * @param defaultAccountId account sent as `?accountId=` on every call that
   *   names none (METRICS_TASK_STORE_ACCOUNT_ID); undefined = all accounts.
   */
  constructor(
    baseUrl: string,
    apiKey: string,
    fetchImpl?: FetchLike,
    private readonly defaultAccountId?: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private account(requested?: string): string | undefined {
    return requested ?? this.defaultAccountId;
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
  }

  private async fetch<T>(
    path: string,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: { ...this.headers(), ...extraHeaders },
    });
    if (!res.ok) {
      throw new TaskStoreClientError(
        res.status,
        await res.text().catch(() => "unknown error"),
      );
    }
    return res.json() as Promise<T>;
  }

  private static query(
    params: Record<string, string | readonly string[] | undefined>,
  ): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (typeof v === "string") {
        if (v !== "") qs.set(k, v);
      } else if (v !== undefined) {
        for (const item of v) qs.append(k, item);
      }
    }
    const s = qs.toString();
    return s ? `?${s}` : "";
  }

  /**
   * Walk the paginated list route at `path` until every record is fetched.
   *
   * The live store defaults to a server `limit` (50) and truncates silently, so
   * a single request drops every record beyond that page. This requests
   * `PAGE_LIMIT` rows at a time and follows the opaque `nextCursor` until it is
   * null (the only completeness signal).
   */
  private async fetchAllPages<T>(
    path: string,
    dataKey: "tasks" | "prs" | "snapshots" | "sessions",
    baseParams: Record<string, string | readonly string[] | undefined>,
    fieldList?: readonly string[],
  ): Promise<T[]> {
    // Window reads (tasks/prs) are projected; coverage snapshots are not.
    const fields = (
      fieldList ??
      (dataKey === "tasks"
        ? TASK_RECORD_FIELDS
        : dataKey === "prs"
          ? PR_RECORD_FIELDS
          : undefined)
    )?.join(",");
    const all: T[] = [];
    let cursor: string | null = null;
    // Hard cap on iterations as a belt-and-suspenders guard against a server
    // that never advances past the same page.
    for (let guard = 0; guard < 10_000; guard++) {
      const params: Record<string, string | readonly string[] | undefined> = {
        ...baseParams,
        limit: String(PAGE_LIMIT),
        fields,
        cursor: cursor ?? undefined,
      };
      const res = await this.fetch<PageEnvelope<T>>(
        `${path}${HttpTaskStoreClient.query(params)}`,
      );
      all.push(...((res[dataKey] as T[] | undefined) ?? []));
      cursor = res.nextCursor ?? null;
      if (cursor === null) break;
    }
    return all;
  }

  /**
   * Export read: yields one store page of tasks at a time (cursor-walked), so
   * a caller can stream rows without holding the whole result. Uses the export
   * field list and always goes to the store (`no-cache`) — never a cached
   * dashboard read — so an export reflects the store as of the request.
   */
  async *exportTaskPages(
    params: { status?: string; repo?: string; accountId?: string } = {},
  ): AsyncGenerator<ExportTaskRecord[], void, undefined> {
    let cursor: string | null = null;
    for (let guard = 0; guard < 10_000; guard++) {
      const qs = HttpTaskStoreClient.query({
        status: params.status,
        repo: params.repo,
        accountId: this.account(params.accountId),
        limit: String(PAGE_LIMIT),
        fields: EXPORT_TASK_FIELDS.join(","),
        cursor: cursor ?? undefined,
      });
      const res: PageEnvelope<ExportTaskRecord> = await this.fetch(
        `/tasks${qs}`,
        { "Cache-Control": "no-cache" },
      );
      const page = res.tasks ?? [];
      if (page.length > 0) yield page;
      cursor = res.nextCursor ?? null;
      if (cursor === null) return;
    }
  }

  /** PR counterpart of {@link exportTaskPages}: one store page per yield. */
  async *exportPrPages(
    params: { repo?: string; accountId?: string; updatedSince?: string } = {},
  ): AsyncGenerator<ExportPrRecord[], void, undefined> {
    let cursor: string | null = null;
    for (let guard = 0; guard < 10_000; guard++) {
      const qs = HttpTaskStoreClient.query({
        repo: params.repo,
        updatedSince: params.updatedSince,
        accountId: this.account(params.accountId),
        limit: String(PAGE_LIMIT),
        fields: EXPORT_PR_FIELDS.join(","),
        cursor: cursor ?? undefined,
      });
      const res: PageEnvelope<ExportPrRecord> = await this.fetch(`/prs${qs}`, {
        "Cache-Control": "no-cache",
      });
      const page = res.prs ?? [];
      if (page.length > 0) yield page;
      cursor = res.nextCursor ?? null;
      if (cursor === null) return;
    }
  }

  /**
   * Passes of one PR, read fresh (never cached) for the findings export. Only
   * `passKey` and `pluginVersion` are kept; the route also returns outcomes and
   * findings, which the export does not use.
   */
  async reviewPassVersions(params: {
    prRecordId: string;
    accountId?: string;
  }): Promise<ReviewPassVersionRecord[]> {
    const qs = HttpTaskStoreClient.query({
      accountId: this.account(params.accountId),
    });
    const res = await this.fetch<{
      passes?: ReviewPassVersionRecord[];
    }>(`/prs/${encodeURIComponent(params.prRecordId)}/review-passes${qs}`, {
      "Cache-Control": "no-cache",
    });
    return (res.passes ?? []).map((p) => ({
      passKey: p.passKey,
      pluginVersion: p.pluginVersion ?? null,
    }));
  }

  /** Review-finding counterpart of {@link exportPrPages}: one store page per yield. */
  async *exportReviewFindingPages(
    params: {
      repo?: string;
      accountId?: string;
      from?: string;
      to?: string;
    } = {},
  ): AsyncGenerator<ReviewFindingRecord[], void, undefined> {
    let cursor: string | null = null;
    for (let guard = 0; guard < 10_000; guard++) {
      const qs = HttpTaskStoreClient.query({
        repo: params.repo,
        from: params.from,
        to: params.to,
        accountId: this.account(params.accountId),
        limit: "500",
        cursor: cursor ?? undefined,
      });
      const res: PageEnvelope<ReviewFindingRecord> = await this.fetch(
        `/review-findings${qs}`,
        { "Cache-Control": "no-cache" },
      );
      const page = res.findings ?? [];
      if (page.length > 0) yield page;
      cursor = res.nextCursor ?? null;
      if (cursor === null) return;
    }
  }

  /** Flattened rows of {@link exportTaskPages}, each exactly once. */
  async *exportTasks(
    params: { status?: string; repo?: string; accountId?: string } = {},
  ): AsyncGenerator<ExportTaskRecord, void, undefined> {
    for await (const page of this.exportTaskPages(params)) yield* page;
  }

  async listTasks(params: {
    from?: string;
    to?: string;
    status?: string;
    repo?: RepoScope;
    accountId?: string;
  }): Promise<TaskRecord[]> {
    // Repo scope and the anchor window are applied by the store (repeated
    // `repo`, inclusive `anchorFrom`/`anchorTo`), so no local re-filter.
    if (isEmptyScope(params.repo)) return [];
    return this.fetchAllPages<TaskRecord>("/tasks", "tasks", {
      status: params.status,
      anchorFrom: params.from,
      anchorTo: params.to,
      repo: params.repo,
      accountId: this.account(params.accountId),
    });
  }

  async listPrs(params: {
    from?: string;
    to?: string;
    reviewState?: string;
    repo?: RepoScope;
    state?: string;
    accountId?: string;
  }): Promise<PrRecord[]> {
    // Filtered by the store like listTasks() above; `state` (open|merged|closed)
    // and reviewState are passed straight through too.
    if (isEmptyScope(params.repo)) return [];
    return this.fetchAllPages<PrRecord>("/prs", "prs", {
      reviewState: params.reviewState,
      state: params.state,
      anchorFrom: params.from,
      anchorTo: params.to,
      repo: params.repo,
      accountId: this.account(params.accountId),
    });
  }

  async listStageTasks(params: {
    from: string;
    to: string;
    repo?: RepoScope;
    accountId?: string;
  }): Promise<StageTaskRecord[]> {
    if (isEmptyScope(params.repo)) return [];
    return this.fetchAllPages<StageTaskRecord>(
      "/tasks",
      "tasks",
      {
        kind: "dev",
        createdFrom: params.from,
        createdTo: params.to,
        repo: params.repo,
        accountId: this.account(params.accountId),
      },
      STAGE_TASK_FIELDS,
    );
  }

  async listStagePrs(params: {
    from?: string;
    to?: string;
    repo?: RepoScope;
    accountId?: string;
  }): Promise<StagePrRecord[]> {
    if (isEmptyScope(params.repo)) return [];
    return this.fetchAllPages<StagePrRecord>(
      "/prs",
      "prs",
      {
        anchorFrom: params.from,
        anchorTo: params.to,
        repo: params.repo,
        accountId: this.account(params.accountId),
      },
      STAGE_PR_FIELDS,
    );
  }

  async listQualityPrs(params: {
    from: string;
    to: string;
    repo?: RepoScope;
    accountId?: string;
    extraFields?: readonly string[];
  }): Promise<QualityPrRecord[]> {
    if (isEmptyScope(params.repo)) return [];
    return this.fetchAllPages<QualityPrRecord>(
      "/prs",
      "prs",
      {
        verdictFrom: params.from,
        verdictTo: params.to,
        repo: params.repo,
        accountId: this.account(params.accountId),
      },
      params.extraFields?.length
        ? [...QUALITY_PR_FIELDS, ...params.extraFields]
        : QUALITY_PR_FIELDS,
    );
  }

  async listSpecs(params: AccountScope = {}): Promise<SpecDocumentRecord[]> {
    const res = await this.fetch<{ documents?: SpecDocumentRecord[] }>(
      `/documents${HttpTaskStoreClient.query({
        kind: "spec",
        accountId: this.account(params.accountId),
      })}`,
    );
    return res.documents ?? [];
  }

  async listPlanTasks(params: {
    from?: string;
    to?: string;
    repo?: RepoScope;
    accountId?: string;
  }): Promise<PlanTaskRecord[]> {
    if (isEmptyScope(params.repo)) return [];
    return this.fetchAllPages<PlanTaskRecord>(
      "/tasks",
      "tasks",
      {
        anchorFrom: params.from,
        anchorTo: params.to,
        repo: params.repo,
        accountId: this.account(params.accountId),
      },
      PLAN_TASK_FIELDS,
    );
  }

  async listVerdictPrs(params: AccountScope = {}): Promise<VerdictPrRecord[]> {
    return this.fetchAllPages<VerdictPrRecord>(
      "/prs",
      "prs",
      { accountId: this.account(params.accountId) },
      VERDICT_PR_FIELDS,
    );
  }

  async listPlanDocuments(
    params: AccountScope = {},
  ): Promise<PlanDocumentRecord[]> {
    const res = await this.fetch<{ documents?: PlanDocumentRecord[] }>(
      `/documents${HttpTaskStoreClient.query({
        kind: "plan",
        accountId: this.account(params.accountId),
      })}`,
    );
    return res.documents ?? [];
  }

  async listSystemCrons(
    params: AccountScope = {},
  ): Promise<SystemCronRecord[]> {
    const res = await this.fetch<{ systemCrons?: SystemCronRecord[] }>(
      `/system-crons${HttpTaskStoreClient.query({ accountId: this.account(params.accountId) })}`,
    );
    return res.systemCrons ?? [];
  }

  async listCronTasks(query: CronTaskQuery): Promise<TaskRecord[]> {
    return this.fetchAllPages<TaskRecord>("/tasks", "tasks", {
      originKind: "cron",
      originRef: query.originRef,
      createdFrom: query.createdFrom,
      createdTo: query.createdTo,
      accountId: this.account(query.accountId),
    });
  }

  async listPrsUpdatedSince(
    since: string,
    params: AccountScope & { until?: string } = {},
  ): Promise<PrRecord[]> {
    return this.fetchAllPages<PrRecord>("/prs", "prs", {
      updatedSince: since,
      updatedBefore: params.until,
      accountId: this.account(params.accountId),
    });
  }

  async listLatestCoverage(params: {
    repo?: RepoScope;
    accountId?: string;
  }): Promise<CoverageSnapshotRecord[]> {
    if (isEmptyScope(params.repo)) return [];
    const res = await this.fetch<{ snapshots?: CoverageSnapshotRecord[] }>(
      `/coverage-snapshots/latest${HttpTaskStoreClient.query({
        repo: params.repo,
        accountId: this.account(params.accountId),
      })}`,
    );
    return res.snapshots ?? [];
  }

  async listCoverageHistory(params: {
    repo?: RepoScope;
    since?: string;
    limit?: number;
    accountId?: string;
  }): Promise<CoverageSnapshotRecord[]> {
    const baseParams = {
      repo: serverRepo(params.repo),
      since: params.since,
      accountId: this.account(params.accountId),
    };
    if (params.limit !== undefined) {
      const res = await this.fetch<PageEnvelope<CoverageSnapshotRecord>>(
        `/coverage-snapshots${HttpTaskStoreClient.query({
          ...baseParams,
          limit: String(params.limit),
        })}`,
      );
      return keepRepoScope(res.snapshots ?? [], params.repo);
    }
    const all = await this.fetchAllPages<CoverageSnapshotRecord>(
      "/coverage-snapshots",
      "snapshots",
      baseParams,
    );
    return keepRepoScope(all, params.repo);
  }

  async listWaitingSessions(
    params: AccountScope = {},
  ): Promise<WaitingSessionRecord[]> {
    return this.fetchAllPages<WaitingSessionRecord>("/sessions", "sessions", {
      state: "waiting",
      accountId: this.account(params.accountId),
    });
  }

  async getReadinessSummary(
    params: AccountScope & { changeWindowDays?: number } = {},
  ): Promise<ReadinessSummaryRecord> {
    return this.fetch<ReadinessSummaryRecord>(
      `/readiness/summary${HttpTaskStoreClient.query({
        accountId: this.account(params.accountId),
        changeWindowDays:
          params.changeWindowDays === undefined
            ? undefined
            : String(params.changeWindowDays),
      })}`,
    );
  }

  async getReadinessCatalogue(): Promise<ReadinessCatalogueRecord> {
    return this.fetch<ReadinessCatalogueRecord>("/readiness/catalogue");
  }

  async getReviewPassSummary(
    params: ReviewPassSummaryQuery = {},
  ): Promise<ReviewPassSummaryRecord> {
    return this.fetch<ReviewPassSummaryRecord>(
      `/review-passes/summary${HttpTaskStoreClient.query({
        repo: params.repo,
        since: params.since,
        until: params.until,
        accountId: this.account(params.accountId),
      })}`,
    );
  }

  async getBlockSummary(
    params: BlockEpisodeQuery,
  ): Promise<BlockSummaryRecord> {
    // An empty repo list matches nothing; sending no `repo` would match all.
    if (isEmptyScope(params.repo)) {
      return {
        byReasonCode: [],
        byResolver: [],
        byEndedBy: [],
        byCategory: [],
        trend: [],
      };
    }
    return this.fetch<BlockSummaryRecord>(
      `/block-episodes/summary${HttpTaskStoreClient.query({
        repo: params.repo,
        subjectKind: params.subjectKind,
        from: params.from,
        to: params.to,
        accountId: this.account(params.accountId),
      })}`,
    );
  }

  async *listBlockEpisodePages(
    params: BlockEpisodeQuery & { reasonCode?: string },
  ): AsyncGenerator<BlockEpisodeRecord[], void, undefined> {
    if (isEmptyScope(params.repo)) return;
    // The list takes one repo, so several repos are walked one after another.
    const repos =
      typeof params.repo === "string" || params.repo === undefined
        ? [params.repo]
        : params.repo;
    for (const repo of repos) {
      let cursor: string | null = null;
      do {
        const res: {
          episodes: BlockEpisodeRecord[];
          nextCursor: string | null;
        } = await this.fetch(
          `/block-episodes${HttpTaskStoreClient.query({
            repo,
            subjectKind: params.subjectKind,
            reasonCode: params.reasonCode,
            from: params.from,
            to: params.to,
            accountId: this.account(params.accountId),
            limit: "500",
            cursor: cursor ?? undefined,
          })}`,
          { "Cache-Control": "no-cache" },
        );
        if (res.episodes.length > 0) yield res.episodes;
        cursor = res.nextCursor ?? null;
      } while (cursor !== null);
    }
  }

  async getWaitingOnDependencyCount(
    params: AccountScope & { repo?: RepoScope },
  ): Promise<number> {
    if (isEmptyScope(params.repo)) return 0;
    // Counts cover every item; `limit=1` keeps the item list small.
    const res = await this.fetch<{
      waiting: { byState: { key: string; count: number }[] };
    }>(
      `/blocked-summary${HttpTaskStoreClient.query({
        repo: params.repo,
        accountId: this.account(params.accountId),
        limit: "1",
      })}`,
    );
    return (
      res.waiting.byState.find((g) => g.key === "waiting_on_dependency")
        ?.count ?? 0
    );
  }

  async listSiblingUsage(
    params: SiblingUsageQuery,
  ): Promise<SiblingUsageRecord[]> {
    const out: SiblingUsageRecord[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10_000; guard++) {
      const res: PageEnvelope<SiblingUsageRecord> = await this.fetch(
        `/review-passes/sibling-usage${HttpTaskStoreClient.query({
          repo: serverRepo(params.repo),
          since: params.from,
          until: params.to,
          accountId: this.account(params.accountId),
          limit: "1000",
          cursor: cursor ?? undefined,
        })}`,
      );
      out.push(...keepRepoScope(res.rows ?? [], params.repo));
      cursor = res.nextCursor ?? null;
      if (cursor === null) break;
    }
    return out;
  }

  async listAdvisorySiblingFindings(
    params: SiblingUsageQuery,
  ): Promise<AdvisorySiblingFindingRecord[]> {
    const out: AdvisorySiblingFindingRecord[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10_000; guard++) {
      const res: PageEnvelope<AdvisorySiblingFindingRecord> = await this.fetch(
        `/review-findings/advisory-siblings${HttpTaskStoreClient.query({
          repo: serverRepo(params.repo),
          since: params.from,
          until: params.to,
          accountId: this.account(params.accountId),
          limit: "500",
          cursor: cursor ?? undefined,
        })}`,
      );
      out.push(...keepRepoScope(res.findings ?? [], params.repo));
      cursor = res.nextCursor ?? null;
      if (cursor === null) break;
    }
    return out;
  }

  async getEditedAfterPlanning(
    params: EditedAfterPlanningQuery,
  ): Promise<EditedAfterPlanningRecord> {
    return this.fetch<EditedAfterPlanningRecord>(
      `/task-summaries/edited-after-planning${HttpTaskStoreClient.query({
        repo: params.repo,
        planDocumentId: params.planDocumentId,
        from: params.from,
        to: params.to,
        accountId: this.account(params.accountId),
      })}`,
    );
  }

  async getVerificationCheckSummary(
    params: VerificationCheckSummaryQuery,
  ): Promise<VerificationCheckSummaryRecord> {
    return this.fetch<VerificationCheckSummaryRecord>(
      `/verification-checks/summary${HttpTaskStoreClient.query({
        from: params.from,
        to: params.to,
        accountId: this.account(params.accountId),
      })}`,
    );
  }
}
