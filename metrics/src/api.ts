/**
 * metrics/src/api.ts
 * Metrics Hono sub-app factory.
 * Endpoints: /metrics/summary, /metrics/trends, /metrics/features, and the
 * merged-PR, coverage, PR-outcome and readiness reads.
 */

import { dirname, join } from "node:path";
import {
  buildSentryInitOptions,
  type ErrorCapturingClient,
} from "@app-vitals/agent-lib/sentry";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { sentry } from "@sentry/hono/bun";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { verify } from "hono/jwt";
import {
  buildDashboardTabs,
  parseRange,
  renderDashboardPage,
  resolveActiveTab,
} from "./dashboard/dashboard-page.ts";
import { registerExportRoutes } from "./export-routes.ts";
import {
  laDateString,
  resolveDateRangeForMeta,
  validateCustomRange,
  wrapResponse,
} from "./formatters.ts";
import {
  type AccountsClient,
  AccountsClientError,
  type PrincipalRecord,
} from "./lib/accounts-client.ts";
import {
  AdminMetricsClientError,
  AdminMetricsTimeoutError,
} from "./lib/admin-metrics-client.ts";
import {
  ACCOUNT_COOKIE,
  AccountSelectionError,
  type AllowedAccounts,
  resolveAccountSelectionWithCookie,
  resolveAllowedAccounts,
} from "./lib/allowed-accounts.ts";
import type { AppHandler, AuthEnv, Caller } from "./lib/api-auth.ts";
import { ErrorSchema } from "./lib/api-schemas.ts";
import { registerWithAuthz } from "./lib/api-utils.ts";
import {
  type Change,
  changeOf,
  compareFigures,
  previousPeriod,
} from "./lib/compare.ts";
import {
  type ConsoleSessionClient,
  unconfiguredConsoleSessions,
} from "./lib/console-session.ts";
import { ApiError, ForbiddenError, makeOnError } from "./lib/errors.ts";
import { createExportSessionGuard } from "./lib/export-guard.ts";
import {
  isAdminAudience,
  isDeniedOwnerGatedPage,
  mayUseOwnerGatedApi,
} from "./lib/owner-role-policy.ts";
import { toReviewerRow } from "./lib/reviewer-ratios.ts";
import {
  createSessionMiddleware,
  SESSION_COOKIE,
} from "./lib/session-middleware.ts";
import {
  accountOnly,
  type MetricsProvider,
  type QueryDateRange,
  type Scope,
  scopeOf,
  type TrendsGroupBy,
} from "./metrics-provider.ts";
import {
  AdherenceCompareQuerySchema,
  AdherenceCompareResultSchema,
  AdherenceResultSchema,
  AdherenceRunsQuerySchema,
  AdherenceRunsResultSchema,
  AdherenceSkippedQuerySchema,
  AdherenceSkippedResultSchema,
  AdherenceTrendQuerySchema,
  AdherenceTrendResultSchema,
  BackToThePlanResultSchema,
  BlockedWorkResultSchema,
  BlocksQuerySchema,
  ComparableQuerySchema,
  CoverageResultSchema,
  DateRangeQuerySchema,
  FeaturesResultSchema,
  MergedPrsQuerySchema,
  MergedPrsResultSchema,
  PerfectPrQuerySchema,
  PerfectPrResultSchema,
  PrOutcomesResultSchema,
  ReadinessCatalogueSchema,
  ReadinessQuerySchema,
  ReadinessResultSchema,
  RepoDateRangeQuerySchema,
  ReviewersResultSchema,
  RunsSummaryResultSchema,
  repoFilterOf,
  SiblingUsefulnessResultSchema,
  StageResultSchema,
  SummaryResultSchema,
  SystemCronsResultSchema,
  TrendsQuerySchema,
  TrendsResultSchema,
} from "./schemas.ts";
import type { DateRange, HogQLResult } from "./types.ts";

// ─── DI interface ─────────────────────────────────────────────────────────────

export interface MetricsDeps {
  /**
   * Backend-agnostic read seam. Required for all metric queries.
   */
  provider?: MetricsProvider;
  dashboardDir?: string;
  sessionSecret?: string;
  /**
   * Confirms session cookies with the console. Without one, cookie requests
   * answer 503 (API keys, offlineMode and dashboardDevAuth do not use it).
   */
  consoleSessions?: ConsoleSessionClient;
  /** Owner-gate: require OWNER role for session-cookie auth. Default false. */
  requireOwnerRole?: boolean;
  /** Offline mode: skip session auth and serve /dashboard as a default local user. Default false. */
  offlineMode?: boolean;
  /**
   * Local-development auth bypass. Unlike offlineMode (which swaps in fixture
   * data), this keeps the real injected provider but relaxes auth so both
   * /dashboard AND /metrics/* are reachable with no session cookie and no
   * Bearer token — there is no login flow in the local `task stack`. The
   * metrics analogue of the admin service's ADMIN_DEV_AUTH. Default false.
   */
  dashboardDevAuth?: boolean;
  /** URL path prefix the app is mounted at (e.g. "/sw"). Injected into dashboard HTML for asset + API fetch URLs. */
  basePath?: string;
  /**
   * Base URL of the admin service (e.g. "http://localhost:3001"), used to make the
   * dashboard toolbar's Agents/Tasks/PRs links absolute when the admin console runs
   * on a different origin (local `task stack`). Falls back to METRICS_ADMIN_APP_URL,
   * then "" (same-origin relative links — the default for single-host ingress).
   */
  adminBaseUrl?: string;
  /**
   * Optional Sentry client for reporting 5xx and unhandled errors. Undefined
   * means Sentry is not initialized (SENTRY_DSN unset) — onError simply skips
   * the capture call. Production wiring in server.ts passes the real `Sentry`
   * from `@sentry/bun` only when SENTRY_DSN is set.
   */
  sentryClient?: ErrorCapturingClient;
  /**
   * Quality tab switch (SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED, read once in
   * server.ts). Off by default: the tab is not offered and every Quality
   * data/export route answers 404. Never affects recording.
   */
  qualityTabEnabled?: boolean;
}

/**
 * Route prefixes that belong to the Quality tab. All answer 404 while the
 * switch is off; later Quality routes register under these.
 */
export const QUALITY_ROUTE_PREFIXES = [
  "/metrics/quality",
  "/metrics/export/quality",
] as const;

// ─── Route definitions (inlined) ─────────────────────────────────────────────

const summaryRoute = createRoute({
  method: "get",
  path: "/metrics/summary",
  summary: "All pipeline metrics",
  description:
    "Returns all Shipwright pipeline metrics: task counts, CI gates, simplify fixes, coverage, reviews, Shipwright PRs merged.",
  request: { query: ComparableQuerySchema },
  responses: {
    200: {
      description: "Summary metrics",
      content: { "application/json": { schema: SummaryResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const trendsRoute = createRoute({
  method: "get",
  path: "/metrics/trends",
  summary: "Time-series trend data",
  description: "Returns event counts grouped by day or week for trend charts.",
  request: { query: TrendsQuerySchema },
  responses: {
    200: {
      description: "Trends data",
      content: { "application/json": { schema: TrendsResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const featuresRoute = createRoute({
  method: "get",
  path: "/metrics/features",
  summary: "Per-feature-prefix pipeline metrics",
  description:
    "Returns per-feature-prefix aggregates: task count, avg hours, CI first-pass rate. Features are grouped by task ID prefix (e.g., MQ, DR).",
  request: { query: RepoDateRangeQuerySchema },
  responses: {
    200: {
      description: "Feature breakdown metrics",
      content: { "application/json": { schema: FeaturesResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const mergedPrsRoute = createRoute({
  method: "get",
  path: "/metrics/merged-prs",
  summary: "Merged PRs by repo and origin",
  description:
    "Returns merged pull requests grouped by repo, origin (shipwright | ci | dependency_bot | human | unknown), and time bucket. `groupBy` is required — day or week.",
  request: { query: MergedPrsQuerySchema },
  responses: {
    200: {
      description: "Merged PRs by repo",
      content: { "application/json": { schema: MergedPrsResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const coverageRoute = createRoute({
  method: "get",
  path: "/metrics/coverage",
  summary: "Latest test coverage per repo with trend",
  description:
    "Returns the newest coverage snapshot per repo (with the line-coverage delta vs. the previous snapshot and a stale flag when older than 14 days) plus a line-coverage trend over the selected range (preset=today|7d|30d|90d or custom from/to; defaults to today). The latest-per-repo rows are independent of the range.",
  request: { query: RepoDateRangeQuerySchema },
  responses: {
    200: {
      description: "Coverage per repo",
      content: { "application/json": { schema: CoverageResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const prOutcomesRoute = createRoute({
  method: "get",
  path: "/metrics/pr-outcomes",
  summary: "PR outcome aggregates per context fingerprint window",
  description:
    "Read-only PR outcomes derived from existing PullRequest fields, per context fingerprint: reviewState mix, avg reviewCycles, avg patchCycles, and median time-to-merge over the window between the fingerprint's first and last seen. A time-window correlation, not per-PR attribution.",
  request: { query: RepoDateRangeQuerySchema },
  responses: {
    200: {
      description: "PR outcome series per context fingerprint window",
      content: { "application/json": { schema: PrOutcomesResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const backToThePlanRoute = createRoute({
  method: "get",
  path: "/metrics/quality/plan",
  summary: "Back to the plan: outcomes by planned complexity and model",
  description:
    "Tasks in range grouped by planned complexity and by planned model, each with pass-out-of-known for the three verdict parts and the overall verdict, plus plans with ten or more tasks (session, plugin version, model, who ran it, task count, share perfect; a plan with no stamp is listed unstamped). A task takes the verdict of its pull request; a task with no pull request or no final verdict is counted in the task total and in no rate. Only served while the Quality tab is enabled.",
  request: { query: RepoDateRangeQuerySchema },
  responses: {
    200: {
      description: "Back-to-the-plan figures",
      content: { "application/json": { schema: BackToThePlanResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Not supported by this provider",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const systemCronsRoute = createRoute({
  method: "get",
  path: "/metrics/system-crons",
  summary: "System-cron work metrics, one row per registered cron",
  description:
    "Per registered system cron: fires (distinct slots), SC- tasks created, and buckets derived from task status and linked-PR state only (shipped, inFlight <24h, stuck >=24h or blocked, failed = cancelled, noOp = done without a PR, pending), plus follow-on tasks (originKind=cron, same originRef, source != system-cron) created and shipped. Crons that created nothing report 0. Each count carries its drill-down filter params.",
  request: { query: DateRangeQuerySchema },
  responses: {
    200: {
      description: "System-cron work metrics",
      content: { "application/json": { schema: SystemCronsResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support system-cron metrics",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const stagesRoute = createRoute({
  method: "get",
  path: "/metrics/quality/stages",
  summary: "Quality tab: stage-by-stage numbers",
  description:
    "The numbers of the six stage cards (PRD, plan session, dev task, review, patch, ship) available from existing task-store lists, for a range and account. A number that cannot be computed (its summary does not exist yet, or its denominator is empty) has value null, never 0. Time to review is exact only for PRs reviewed once: the reviewed time is overwritten on each review cycle. Answers 404 while the Quality tab switch is off.",
  request: { query: RepoDateRangeQuerySchema },
  responses: {
    200: {
      description: "Stage numbers",
      content: { "application/json": { schema: StageResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support stage metrics",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const perfectPrRoute = createRoute({
  method: "get",
  path: "/metrics/quality/perfect-pr",
  summary: "Quality tab: the perfect pull request",
  description:
    "Perfect-PR figures for Shipwright-origin PRs in a range and account. Headline is perfect / (perfect + missed); a blank verdict is in neither side. Each of the three parts (commits, ci, review) is pass / (pass + miss) with unknown reported separately. Also returns the blank and closed-without-merge counts, the stricter 30-day outcome as known-perfect out of known, and a trend with one bucket per week (default, Monday-anchored) or per day (`groupBy=day`). `groupBy=repo|account` keeps the weekly trend and adds `groups` (headline and parts per repo or account); `includeMissed=true` adds `missedPrs` and `missedTotal` (`limit`, default 50, max 200). `compare=previous` adds the same figures for the equal-length period before, with the change per figure. A merged PR is placed by its merge time, a PR closed without merge by its verdict's evaluation time. trend.releases is always empty for now. Answers 404 while the Quality tab switch is off.",
  request: { query: PerfectPrQuerySchema },
  responses: {
    200: {
      description: "Perfect-PR figures",
      content: { "application/json": { schema: PerfectPrResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support perfect-PR metrics",
      content: { "application/json": { schema: ErrorSchema } },
    },
    502: {
      description: "The task-store read failed",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const readinessRoute = createRoute({
  method: "get",
  path: "/metrics/readiness",
  summary: "Fleet agent-readiness roll-up",
  description:
    "The task store's fleet readiness summary: percent of repos at Level 3+, per-repo level and failing checks (each with its owner cron and whether that owner is running), and a 12-week trend. Per-repo level changes, per-cron status inputs and failing-check titles/reasons are passed through; `changeWindowDays` (1, 7, 30 default, 90) sets the level-change window. Not date-range scoped. Authenticated only; there is no public variant.",
  request: { query: ReadinessQuerySchema },
  responses: {
    200: {
      description: "Readiness summary",
      content: { "application/json": { schema: ReadinessResultSchema } },
    },
    400: {
      description: "Unsupported changeWindowDays",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support readiness",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const runsSummaryRoute = createRoute({
  method: "get",
  path: "/metrics/runs/summary",
  summary: "Runs, cost, tokens and duration by command, agent and day",
  description:
    "The admin service's run summary passed through: cron runs started in the range as `totals` and grouped `byCommand` (the dispatching phase cron's name), `byAgent` and `byDay` (UTC day of start). Each group has `runs`, `costUsd`, `tokens` (`input`, `output`, `cacheRead`, `cacheCreation`, `total`) and `durationMs` (completed runs only). Scoped to the picker's account via `accountId`. Range is `preset` or `from`/`to` (the end day is included). Cron runs carry no repo, so a `repo` filter answers 400. Answers 502 `{ error: \"run summary not available\" }` when the admin call fails and 504 when the admin service does not answer within the client timeout. Authenticated only.",
  request: { query: DateRangeQuerySchema },
  responses: {
    200: {
      description: "Run summary",
      content: { "application/json": { schema: RunsSummaryResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support the run summary",
      content: { "application/json": { schema: ErrorSchema } },
    },
    502: {
      description: "Run summary not available (the admin call failed)",
      content: { "application/json": { schema: ErrorSchema } },
    },
    504: {
      description: "The admin service did not answer in time (timeout)",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const adherenceRoute = createRoute({
  method: "get",
  path: "/metrics/quality/adherence",
  summary: "Quality tab: skill adherence summary",
  description:
    'The admin service\'s summarised adherence report passed through: per command (dev-task, review, patch) the judged `runs`, `adherentRuns` and per required step the `followed`, `skipped` and `unmeasured` counts. Scoped to the picker\'s account via `accountId`. Range is `preset` or `from`/`to` (the end day is included). Answers 502 `{ error: "adherence not available" }` when the admin call fails, so the page can show "not available", and 504 `{ error: "adherence summary timed out waiting for the admin service" }` when the admin service does not answer within the client timeout. Authenticated only; 404 while the Quality tab is off.',
  request: { query: DateRangeQuerySchema },
  responses: {
    200: {
      description: "Adherence summary",
      content: { "application/json": { schema: AdherenceResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support the adherence summary",
      content: { "application/json": { schema: ErrorSchema } },
    },
    502: {
      description: "Adherence not available (the admin call failed)",
      content: { "application/json": { schema: ErrorSchema } },
    },
    504: {
      description: "The admin service did not answer in time (timeout)",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const jsonContent = <T extends z.ZodType>(schema: T) => ({
  "application/json": { schema },
});

const ADHERENCE_READ_DESCRIPTION =
  "Passes the admin service's read through. Scoped to the picker's account via `accountId`. Filters (`repo`: one repo, `command`, `agent`) are echoed in `meta.filters`. Answers 502 `{ error: \"adherence not available\" }` when the admin call fails and 504 when the admin service does not answer within the client timeout. Authenticated only; 404 while the Quality tab is off.";

const adherenceReadResponses = (
  description: string,
  schema: Parameters<typeof jsonContent>[0],
) => ({
  200: { description, content: jsonContent(schema) },
  400: { description: "Invalid parameters", content: jsonContent(ErrorSchema) },
  401: { description: "Unauthorized", content: jsonContent(ErrorSchema) },
  500: { description: "Query error", content: jsonContent(ErrorSchema) },
  501: {
    description: "Provider does not support the adherence reads",
    content: jsonContent(ErrorSchema),
  },
  502: {
    description: "Adherence not available (the admin call failed)",
    content: jsonContent(ErrorSchema),
  },
  504: {
    description: "The admin service did not answer in time (timeout)",
    content: jsonContent(ErrorSchema),
  },
});

const adherenceTrendRoute = createRoute({
  method: "get",
  path: "/metrics/quality/adherence/trend",
  summary: "Quality tab: skill adherence by day or week",
  description: `The adherence summary counts per command split into day or week buckets by run start (\`groupBy\`, default week, Monday-anchored UTC): per bucket the judged \`runs\`, \`adherentRuns\`, \`rate\` and per required step the followed, skipped and unmeasured counts. ${ADHERENCE_READ_DESCRIPTION}`,
  request: { query: AdherenceTrendQuerySchema },
  responses: adherenceReadResponses(
    "Adherence trend",
    AdherenceTrendResultSchema,
  ),
});

const adherenceCompareRoute = createRoute({
  method: "get",
  path: "/metrics/quality/adherence/compare",
  summary: "Quality tab: adherence compared with the previous period",
  description: `One command (default dev-task) over the range and the equal-length period just before it (\`compare=previous\`, the only mode; \`meta.compare\` states both periods): each period's rate and run counts and their change, and, when both have at least \`minRuns\` runs (default 20), per step the skipped share per period ordered by contribution, the reasons behind worsened steps, and splits by repo, agent, command variant and plugin version; otherwise \`enoughData: false\` with the counts only. ${ADHERENCE_READ_DESCRIPTION}`,
  request: { query: AdherenceCompareQuerySchema },
  responses: adherenceReadResponses(
    "Adherence period comparison",
    AdherenceCompareResultSchema,
  ),
});

const adherenceSkippedRoute = createRoute({
  method: "get",
  path: "/metrics/quality/adherence/skipped",
  summary: "Quality tab: skipped required steps as JSON rows",
  description: `The rows behind the skipped-steps CSV export as JSON: one per skipped required step of a dev-task, review or patch run (plus unmeasured steps that carry a stated reason), with \`command\`, \`runId\`, \`startedAt\`, \`repo\`, \`prNumber\`, \`stepNumber\`, \`title\`, \`status\`, \`reason\` and \`reasonSource\`. Paged with \`limit\` (default 100, max 1000) and \`offset\`; the payload carries \`total\` and \`nextOffset\`. \`from\` may equal \`to\` to read one day. ${ADHERENCE_READ_DESCRIPTION}`,
  request: { query: AdherenceSkippedQuerySchema },
  responses: adherenceReadResponses(
    "Skipped required steps",
    AdherenceSkippedResultSchema,
  ),
});

const adherenceRunsRoute = createRoute({
  method: "get",
  path: "/metrics/quality/adherence/runs",
  summary: "Quality tab: every adherence run on one task or PR",
  description: `Every dev-task, review and patch run on one task or PR (\`itemId\`, required), oldest first, each with its required steps (ran, skipped or unmeasured, with the stored reason for a skip). The range is optional here: without \`preset\` or \`from\`/\`to\` the whole history of the item is read. ${ADHERENCE_READ_DESCRIPTION}`,
  request: { query: AdherenceRunsQuerySchema },
  responses: adherenceReadResponses(
    "Runs on the item",
    AdherenceRunsResultSchema,
  ),
});

const siblingUsefulnessRoute = createRoute({
  method: "get",
  path: "/metrics/quality/sibling-usefulness",
  summary: "Quality tab: how useful sibling repos were to reviews",
  description:
    "Per repo and in total over a range and account, from review-pass data only (no reviewer or finding text): `reviewsWithSiblingsOffered` and `reviewsWithSiblingOpened` (review passes, each counted once), `advisoryFindings` (findings that relied on a sibling), `advisoryVerified` and `verifiedShare` (those the verifier substantiated; 0 with no findings), `advisoryNotRaisedBySameRepo` (advisory findings raised only by reviewers that opened a sibling) and `scan` (`statusCounts` of passes by private-scan status, `durationMs` median `p50` and 95th-percentile `p95`, 0 when none was recorded). An empty window returns no repos and zeros in `total`. Range is `preset` or `from`/`to` (the end day is included). Authenticated only; 404 while the Quality tab is off.",
  request: { query: RepoDateRangeQuerySchema },
  responses: {
    200: {
      description: "Sibling usefulness figures",
      content: {
        "application/json": { schema: SiblingUsefulnessResultSchema },
      },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support sibling usefulness",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const reviewersRoute = createRoute({
  method: "get",
  path: "/metrics/quality/reviewers",
  summary: "Quality tab: review-pass summary by reviewer type",
  description:
    "One row per reviewer type present in the range, from the task store's review-pass summary: `passes`, `returned`, `survived`, `posted`, `caughtAlone` (merged findings only this reviewer raised), `alsoRaised` (raised by this reviewer and at least one other), `findingsPerPass` (returned / passes) and `shareUpheld` ({ survived, returned, ratio }, ratio null when the reviewer returned nothing). `ranWhenConfigured` is not available (`{ available: false, value: null }`): the adherence summary does not carry it. Findings rejected at patch are not part of `returned`. Range is `preset` or `from`/`to` (the end day is included). Authenticated only; 404 while the Quality tab is off.",
  request: { query: RepoDateRangeQuerySchema },
  responses: {
    200: {
      description: "Reviewer summary",
      content: { "application/json": { schema: ReviewersResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support the review-pass summary",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const blocksRoute = createRoute({
  method: "get",
  path: "/metrics/quality/blocks",
  summary: "Quality tab: blocked work by category",
  description:
    "Over blocks started in the range, from the task store's block episodes: `headline` (`blocks`, `openNow` and `named` as count over total), `categories` with the reason `codes` inside each (episodes, open, total, median and 90th-percentile duration, and each code's expected resolver), the weekly `trend`, the ten most frequent `unnamedTexts` among blocks in the `unnamed` category (digits and commit ids collapsed to `<n>`), `waitingOnDependency`, the tasks waiting on an earlier task now (0 for `subjectKind=pull_request`) and `reasonSources`: how the reasons arrived (`sent`, `parsed` and `missing` as count over the blocks with a recorded source, `notRecorded` apart, and `missingByMethod`), null when the task store does not report it. `subjectKind` narrows to tasks or PR records. Range is `preset` or `from`/`to` (the end day is included). Authenticated only, never public (raw reason text can hold private detail); 404 while the Quality tab is off.",
  request: { query: BlocksQuerySchema },
  responses: {
    200: {
      description: "Blocked work figures",
      content: { "application/json": { schema: BlockedWorkResultSchema } },
    },
    400: {
      description: "Invalid parameters",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support blocked work",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const readinessCatalogueRoute = createRoute({
  method: "get",
  path: "/metrics/readiness/catalogue",
  summary: "Agent-readiness catalogue",
  description:
    "The task store's static readiness catalogue (levels, checks, owning crons and per-level descriptions), passed through. Authenticated only; there is no public variant.",
  responses: {
    200: {
      description: "Readiness catalogue",
      content: { "application/json": { schema: ReadinessCatalogueSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Query error",
      content: { "application/json": { schema: ErrorSchema } },
    },
    501: {
      description: "Provider does not support the readiness catalogue",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function resolveDateRange(
  preset: string | undefined,
  from: string | undefined,
  to: string | undefined,
): QueryDateRange {
  if (
    preset === "today" ||
    preset === "7d" ||
    preset === "30d" ||
    preset === "90d"
  )
    return preset;
  if (from && to) return { from, to } as DateRange;
  return "today";
}

function rowToObject(
  result: HogQLResult,
  rowIndex = 0,
): Record<string, unknown> | null {
  if (!result.results[rowIndex]) return null;
  const row = result.results[rowIndex] as unknown[];
  return Object.fromEntries(result.columns.map((col, i) => [col, row[i]]));
}

function resultToRows(result: HogQLResult): Record<string, unknown>[] {
  return result.results.map((raw) =>
    Object.fromEntries(
      result.columns.map((col, i) => [col, (raw as unknown[])[i]]),
    ),
  );
}

function toNum(v: unknown): number {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isNaN(n) ? 0 : n;
}

function toNumOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

function handleQueryError(
  c: { json: (v: unknown, s: number) => Response },
  err: unknown,
): Response {
  const msg = err instanceof Error ? err.message : String(err);
  return c.json({ error: msg }, 500);
}

// ─── Provider-bound handler factories ────────────────────────────────────────
//
// The summary/trends/features handlers depend only on a MetricsProvider,
// so they are extracted into factories that close over the provider. Both the
// authenticated app (createMetricsApp) and the public app
// (createPublicMetricsApp) register the same handler logic against their own
// route definitions — no duplicated aggregation code.

/** The summary figures from one summary row. */
function summaryFigures(row: Record<string, unknown>) {
  const ciTotal = toNum(row.ci_gates_total);
  const ciFirst = toNum(row.ci_first_pass);
  const cleanFirstReviewTotal = toNum(row.clean_first_review_total);
  const cleanFirstReviewClean = toNum(row.clean_first_review_clean);
  const avgEstimated = toNumOrNull(row.avg_estimated_hours);
  const tasksCompleted = toNum(row.tasks_completed);
  const tasksBlocked = toNum(row.tasks_blocked);

  const ciFirstPassRate =
    ciTotal > 0 ? Math.round((ciFirst / ciTotal) * 10000) / 100 : null;
  const cleanFirstReviewRate =
    cleanFirstReviewTotal > 0
      ? Math.round((cleanFirstReviewClean / cleanFirstReviewTotal) * 10000) /
        100
      : null;
  const taskBlockedRate =
    tasksCompleted + tasksBlocked > 0
      ? Math.round((tasksBlocked / (tasksCompleted + tasksBlocked)) * 10000) /
        100
      : null;

  const mergedPrsTotal = toNum(row.merged_prs_total);
  const avgCycleTimeRaw = toNumOrNull(row.avg_cycle_time_hours);
  const avgCycleTimeHours = avgCycleTimeRaw === 0 ? null : avgCycleTimeRaw;

  return {
    tasksCompleted,
    tasksBlocked,
    taskBlockedRate,
    avgCycleTimeHours,
    avgEstimatedHours: avgEstimated,
    ciGatesTotal: ciTotal,
    ciFirstPass: ciFirst,
    ciFirstPassRate,
    avgFixAttempts: toNumOrNull(row.avg_fix_attempts),
    simplifyTotal: toNum(row.simplify_total),
    simplifyTotalFixes: toNum(row.simplify_total_fixes),
    simplifyTotalDry: toNum(row.simplify_total_dry),
    simplifyTotalDeadCode: toNum(row.simplify_total_dead_code),
    simplifyTotalNaming: toNum(row.simplify_total_naming),
    simplifyTotalComplexity: toNum(row.simplify_total_complexity),
    simplifyTotalConsistency: toNum(row.simplify_total_consistency),
    cleanFirstReviewTotal,
    cleanFirstReviewClean,
    cleanFirstReviewRate,
    shipwrightPrsMerged: toNum(row.shipwright_prs_merged),
    mergedPrsTotal,
    shipwrightShare:
      mergedPrsTotal > 0
        ? Math.round(
            (toNum(row.shipwright_prs_merged) / mergedPrsTotal) * 10000,
          ) / 100
        : null,
    shipwrightPrsMerged7d: toNum(row.shipwright_prs_merged_7d),
    cronTasksCreated: toNumOrNull(row.cron_tasks_created),
    cronTasksShipped: toNumOrNull(row.cron_tasks_shipped),
    avgMergeToDeployedHours: toNumOrNull(row.avg_merge_to_deployed_hours),
    mergeToDeployedTasks: toNum(row.merge_to_deployed_tasks),
    waitingOnPersonCount: toNumOrNull(row.waiting_on_person),
    noCoverageRepos: Array.isArray(row.no_coverage_repos)
      ? (row.no_coverage_repos as string[])
      : null,
    complexityDist: {
      c1: toNum(row.complexity_1),
      c2: toNum(row.complexity_2),
      c3: toNum(row.complexity_3),
      c4: toNum(row.complexity_4),
      c5: toNum(row.complexity_5),
    },
  };
}

/** Summary figures compared with the previous period: every rate and count. The range-independent 7-day figure, the live waiting-on-a-person snapshot, the complexity distribution and the no-coverage list are not comparable. */
const SUMMARY_COMPARED_FIGURES = [
  "tasksCompleted",
  "tasksBlocked",
  "taskBlockedRate",
  "avgCycleTimeHours",
  "avgEstimatedHours",
  "ciGatesTotal",
  "ciFirstPass",
  "ciFirstPassRate",
  "avgFixAttempts",
  "simplifyTotal",
  "simplifyTotalFixes",
  "simplifyTotalDry",
  "simplifyTotalDeadCode",
  "simplifyTotalNaming",
  "simplifyTotalComplexity",
  "simplifyTotalConsistency",
  "cleanFirstReviewTotal",
  "cleanFirstReviewClean",
  "cleanFirstReviewRate",
  "shipwrightPrsMerged",
  "mergedPrsTotal",
  "shipwrightShare",
  "cronTasksCreated",
  "cronTasksShipped",
  "avgMergeToDeployedHours",
  "mergeToDeployedTasks",
] as const;

function makeSummaryHandler(
  provider: MetricsProvider,
): AppHandler<typeof summaryRoute> {
  return async (c) => {
    const { preset, from, to, compare } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }

    const dateRange = resolveDateRange(preset, from, to);
    const dateRangeMeta = resolveDateRangeForMeta(preset, from, to);
    const repos = requestRepos(c);
    const startMs = Date.now();

    try {
      const result = await provider.query({
        ...readScope(c, repos),
        kind: "summary",
        range: dateRange,
      });
      const figures = summaryFigures(rowToObject(result) ?? {});
      let data: Record<string, unknown> = figures;
      let compareMeta: Record<string, unknown> = {};
      if (compare) {
        const comparison = previousComparison(dateRangeMeta);
        const previousResult = await provider.query({
          ...readScope(c, repos),
          kind: "summary",
          range: comparison.range,
        });
        const previous = summaryFigures(rowToObject(previousResult) ?? {});
        data = {
          ...figures,
          previous,
          change: compareFigures(figures, previous, SUMMARY_COMPARED_FIGURES),
        };
        compareMeta = { compare: comparison.meta };
      }

      return c.json(
        wrapResponse(data, {
          dateRange: dateRangeMeta,
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
          ...compareMeta,
          ...filtersMeta(repos),
        }),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

function makeTrendsHandler(
  provider: MetricsProvider,
): AppHandler<typeof trendsRoute> {
  return async (c) => {
    const { preset, from, to, groupBy } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }

    const dateRange = resolveDateRange(preset, from, to);
    const dateRangeMeta = resolveDateRangeForMeta(preset, from, to);
    const grouping = (groupBy ?? "day") as TrendsGroupBy;
    const repos = requestRepos(c);
    const startMs = Date.now();

    try {
      const result = await provider.query({
        ...readScope(c, repos),
        kind: "trends",
        range: dateRange,
        groupBy: grouping,
      });

      const rows = result.results.map((raw) => {
        const row = Object.fromEntries(
          result.columns.map((col, i) => [col, (raw as unknown[])[i]]),
        );
        return {
          period: String(row.period ?? ""),
          tasksCompleted: toNum(row.tasks_completed),
          ciGates: toNum(row.ci_gates),
          ciFirstPass: toNum(row.ci_first_pass),
          ciFirstPassCount: toNum(row.ci_first_pass_count),
          simplifyPasses: toNum(row.simplify_passes),
          simplifyFixes: toNum(row.simplify_fixes),
          tasksBlocked: toNum(row.tasks_blocked),
          cleanFirstReviewTotal: toNum(row.clean_first_review_total),
          tasksStarted: toNum(row.tasks_started),
          cleanFirstReviewClean: toNum(row.clean_first_review_clean),
          avgEstimatedHours: toNumOrNull(row.avg_estimated_hours),
          avgFixAttempts: toNumOrNull(row.avg_fix_attempts),
          avgCycleTimeHours: toNumOrNull(row.avg_cycle_time_hours),
          shipwrightPrsMerged: toNum(row.shipwright_prs_merged),
          simplifyTotalDry: toNum(row.simplify_total_dry),
          simplifyTotalDeadCode: toNum(row.simplify_total_dead_code),
          simplifyTotalNaming: toNum(row.simplify_total_naming),
          simplifyTotalComplexity: toNum(row.simplify_total_complexity),
          simplifyTotalConsistency: toNum(row.simplify_total_consistency),
        };
      });

      return c.json(
        wrapResponse(
          { rows },
          {
            dateRange: dateRangeMeta,
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
            ...filtersMeta(repos),
          },
        ),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

function makeFeaturesHandler(
  provider: MetricsProvider,
): AppHandler<typeof featuresRoute> {
  return async (c) => {
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }

    const dateRange = resolveDateRange(preset, from, to);
    const dateRangeMeta = resolveDateRangeForMeta(preset, from, to);
    const repos = requestRepos(c);
    const startMs = Date.now();

    try {
      const [tasksResult, ciResult] = await Promise.all([
        provider.query({
          ...readScope(c, repos),
          kind: "featuresTasks",
          range: dateRange,
        }),
        provider.query({
          ...readScope(c, repos),
          kind: "featuresCi",
          range: dateRange,
        }),
      ]);

      const ciByPrefix = new Map<
        string,
        { total: number; firstPass: number }
      >();
      for (const raw of ciResult.results) {
        const row = Object.fromEntries(
          ciResult.columns.map((col, i) => [col, (raw as unknown[])[i]]),
        );
        const prefix = String(row.feature_prefix ?? "");
        if (prefix) {
          ciByPrefix.set(prefix, {
            total: toNum(row.ci_total),
            firstPass: toNum(row.ci_first_pass),
          });
        }
      }

      const features = tasksResult.results.map((raw) => {
        const row = Object.fromEntries(
          tasksResult.columns.map((col, i) => [col, (raw as unknown[])[i]]),
        );
        const prefix = String(row.feature_prefix ?? "");
        const avgActualH = toNumOrNull(row.avg_actual_h);
        const avgEstimatedH = toNumOrNull(row.avg_estimated_h);

        const ci = ciByPrefix.get(prefix);
        const ciFirstPassRate =
          ci && ci.total > 0
            ? Math.round((ci.firstPass / ci.total) * 10000) / 100
            : null;

        const cleanFirstReviewTotal = toNum(row.clean_first_review_total);
        const cleanFirstReviewClean = toNum(row.clean_first_review_clean);
        const cleanFirstReviewRate =
          cleanFirstReviewTotal > 0
            ? Math.round(
                (cleanFirstReviewClean / cleanFirstReviewTotal) * 10000,
              ) / 100
            : null;

        return {
          prefix,
          tasksCompleted: toNum(row.tasks_completed),
          avgActualH,
          avgEstimatedH,
          ciFirstPassRate,
          cleanFirstReviewTotal,
          cleanFirstReviewClean,
          cleanFirstReviewRate,
        };
      });

      return c.json(
        wrapResponse(
          { features },
          {
            dateRange: dateRangeMeta,
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
            ...filtersMeta(repos),
          },
        ),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/pr-outcomes (PAU-1.8) ───────────────────────────────────────

function makePrOutcomesHandler(
  provider: MetricsProvider,
): AppHandler<typeof prOutcomesRoute> {
  return async (c) => {
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }

    const dateRangeMeta = resolveDateRangeForMeta(preset, from, to);
    const repos = requestRepos(c);

    try {
      const result = await provider.query({
        ...readScope(c, repos),
        kind: "prOutcomes",
        range: resolveDateRange(preset, from, to),
      });
      const series = resultToRows(result).map((r) => ({
        contextFingerprint: String(r.context_fingerprint),
        windowFrom: String(r.window_from),
        windowTo: String(r.window_to),
        prs: toNum(r.prs),
        merged: toNum(r.merged),
        reviewState: {
          approved: toNum(r.approved),
          posted: toNum(r.posted),
          other: toNum(r.other),
        },
        avgReviewCycles: toNumOrNull(r.avg_review_cycles),
        avgPatchCycles: toNumOrNull(r.avg_patch_cycles),
        medianTimeToMergeMs: toNumOrNull(r.median_time_to_merge_ms),
      }));
      return c.json(
        {
          from: dateRangeMeta.from,
          to: dateRangeMeta.to,
          attribution: "window-correlation" as const,
          series,
          ...(repos ? { meta: filtersOnly(repos) } : {}),
        },
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/system-crons (SCM-8.3) ──────────────────────────────────────

function makeSystemCronsHandler(
  provider: MetricsProvider,
): AppHandler<typeof systemCronsRoute> {
  return async (c) => {
    const noRepo = rejectRepoFilter(c, "/metrics/system-crons");
    if (noRepo) return noRepo;
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const crons = provider.systemCrons?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!crons) {
      return c.json({ error: "system-cron metrics not supported" }, 501);
    }

    try {
      const result = await crons(scope, resolveDateRange(preset, from, to));
      return c.json(result, 200);
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/quality/perfect-pr ──────────────────────────────────────────

function makePerfectPrHandler(
  provider: MetricsProvider,
): AppHandler<typeof perfectPrRoute> {
  return async (c) => {
    const { preset, from, to, groupBy, compare, includeMissed, limit } =
      c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const repos = requestRepos(c);
    const perfectPr = provider.perfectPr?.bind(provider);
    const scope = readScope(c, repos);
    if (!perfectPr) {
      return c.json({ error: "perfect-PR metrics not supported" }, 501);
    }

    try {
      const grouping = groupBy ?? "week";
      // The previous period keeps the trend bucket only: groups and the
      // missed list describe the current period.
      const trendBucket = grouping === "day" ? "day" : "week";
      const result = await perfectPr(
        scope,
        resolveDateRange(preset, from, to),
        grouping,
        includeMissed ? { includeMissed: true, limit } : undefined,
      );
      if (!compare) return c.json(withFilters(result, repos), 200);

      const cmp = previousComparison(resolveDateRangeForMeta(preset, from, to));
      const previous = await perfectPr(scope, cmp.range, trendBucket);
      const withMeta = (r: typeof result) => ({
        ...withFilters(r, repos),
        meta: { ...withFilters(r, repos).meta, compare: cmp.meta },
      });
      return c.json(
        {
          ...withMeta(result),
          previous: withFilters(previous, repos),
          change: {
            headline: compareFigures(result.headline, previous.headline, [
              "perfect",
              "missed",
              "final",
              "rate",
            ]),
            blank: changeOf(result.blank, previous.blank),
            closedWithoutMerge: changeOf(
              result.closedWithoutMerge,
              previous.closedWithoutMerge,
            ),
            strict: compareFigures(result.strict, previous.strict, [
              "perfect",
              "known",
              "rate",
            ]),
          },
        },
        200,
      );
    } catch (err) {
      console.warn("[metrics] perfect-pr: task-store read failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ error: "perfect-PR figures not available" }, 502);
    }
  };
}

// ─── /metrics/quality/sibling-usefulness ──────────────────────────────────

function makeSiblingUsefulnessHandler(
  provider: MetricsProvider,
): AppHandler<typeof siblingUsefulnessRoute> {
  return async (c) => {
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const repos = requestRepos(c);
    const siblingUsefulness = provider.siblingUsefulness?.bind(provider);
    const scope = readScope(c, repos);
    if (!siblingUsefulness) {
      return c.json({ error: "sibling usefulness not supported" }, 501);
    }

    try {
      const result = await siblingUsefulness(
        scope,
        resolveDateRange(preset, from, to),
      );
      return c.json(withFilters(result, repos), 200);
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/quality/stages ──────────────────────────────────────────────

function makeStagesHandler(
  provider: MetricsProvider,
): AppHandler<typeof stagesRoute> {
  return async (c) => {
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const repos = requestRepos(c);
    const stages = provider.stages?.bind(provider);
    const scope = readScope(c, repos);
    if (!stages) {
      return c.json({ error: "stage metrics not supported" }, 501);
    }

    try {
      const result = await stages(scope, resolveDateRange(preset, from, to));
      return c.json(withFilters(result, repos), 200);
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/quality/plan (metrics-quality-tab-5.10) ─────────────────────

function makeBackToThePlanHandler(
  provider: MetricsProvider,
): AppHandler<typeof backToThePlanRoute> {
  return async (c) => {
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const repos = requestRepos(c);
    const plan = provider.backToThePlan?.bind(provider);
    const scope = readScope(c, repos);
    if (!plan) {
      return c.json({ error: "back-to-the-plan metrics not supported" }, 501);
    }

    try {
      const result = await plan(scope, resolveDateRange(preset, from, to));
      return c.json(withFilters(result, repos), 200);
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/readiness (RDY-5.1) ─────────────────────────────────────────

function makeReadinessCatalogueHandler(
  provider: MetricsProvider,
): AppHandler<typeof readinessCatalogueRoute> {
  return async (c) => {
    const noRepo = rejectRepoFilter(c, "/metrics/readiness/catalogue");
    if (noRepo) return noRepo;
    const readinessCatalogue = provider.readinessCatalogue?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!readinessCatalogue) {
      return c.json({ error: "readiness catalogue not supported" }, 501);
    }
    const startMs = Date.now();
    try {
      const result = await readinessCatalogue(scope);
      return c.json(
        wrapResponse(result, {
          dateRange: resolveDateRangeForMeta(undefined, undefined, undefined),
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
        }),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

function makeReadinessHandler(
  provider: MetricsProvider,
): AppHandler<typeof readinessRoute> {
  return async (c) => {
    const noRepo = rejectRepoFilter(c, "/metrics/readiness");
    if (noRepo) return noRepo;
    const readiness = provider.readiness?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!readiness) {
      return c.json({ error: "readiness not supported" }, 501);
    }
    const { changeWindowDays } = c.req.valid("query");
    const startMs = Date.now();
    try {
      const result = await readiness(
        scope,
        changeWindowDays === undefined ? undefined : Number(changeWindowDays),
      );
      const now = new Date();
      return c.json(
        wrapResponse(result, {
          dateRange: resolveDateRangeForMeta(undefined, undefined, undefined),
          generatedAt: now.toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
        }),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/quality/reviewers (metrics-quality-tab 5.6) ─────────────────

function makeReviewersHandler(
  provider: MetricsProvider,
): AppHandler<typeof reviewersRoute> {
  return async (c) => {
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const repos = requestRepos(c);
    const summary = provider.reviewPassSummary?.bind(provider);
    const scope = readScope(c, repos);
    if (!summary) {
      return c.json({ error: "review-pass summary not supported" }, 501);
    }

    const startMs = Date.now();
    try {
      const result = await summary(scope, resolveDateRange(preset, from, to));
      return c.json(
        wrapResponse(
          { reviewers: result.reviewers.map(toReviewerRow) },
          {
            dateRange: resolveDateRangeForMeta(preset, from, to),
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
            ...filtersMeta(repos),
          },
        ),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/quality/blocks (block-reasons 4.2) ──────────────────────────

function makeBlocksHandler(
  provider: MetricsProvider,
): AppHandler<typeof blocksRoute> {
  return async (c) => {
    const { preset, from, to, subjectKind } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const repos = requestRepos(c);
    const blockedWork = provider.blockedWork?.bind(provider);
    const scope = readScope(c, repos);
    if (!blockedWork) {
      return c.json({ error: "blocked work not supported" }, 501);
    }

    const startMs = Date.now();
    try {
      const result = await blockedWork(
        scope,
        resolveDateRange(preset, from, to),
        subjectKind,
      );
      return c.json(
        wrapResponse(result, {
          dateRange: resolveDateRangeForMeta(preset, from, to),
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
          ...filtersMeta(repos),
        }),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/quality/adherence (metrics-quality-tab 5.8) ─────────────────

function makeAdherenceHandler(
  provider: MetricsProvider,
): AppHandler<typeof adherenceRoute> {
  return async (c) => {
    const noRepo = rejectRepoFilter(c, "/metrics/quality/adherence");
    if (noRepo) return noRepo;
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const summary = provider.adherenceSummary?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!summary) {
      return c.json({ error: "adherence summary not supported" }, 501);
    }

    const startMs = Date.now();
    try {
      const result = await summary(scope, resolveDateRange(preset, from, to));
      return c.json(
        wrapResponse(result, {
          dateRange: resolveDateRangeForMeta(preset, from, to),
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
        }),
        200,
      );
    } catch (err) {
      if (err instanceof AdminMetricsTimeoutError) {
        console.error(`[metrics] adherence summary timed out: ${err.message}`);
        return c.json(
          {
            error: "adherence summary timed out waiting for the admin service",
          },
          504,
        );
      }
      if (err instanceof AdminMetricsClientError) {
        console.error(`[metrics] adherence summary failed: ${err.message}`);
        return c.json({ error: "adherence not available" }, 502);
      }
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/quality/adherence/{trend,compare,skipped,runs} (readonly-mcp-server 6.4)

/** 502 / 504 for a failed admin adherence read, like the summary route. */
function adherenceReadError(
  c: { json: (v: unknown, s: number) => Response },
  what: string,
  err: unknown,
): Response {
  if (err instanceof AdminMetricsTimeoutError) {
    console.error(`[metrics] adherence ${what} timed out: ${err.message}`);
    return c.json(
      {
        error: `adherence ${what} timed out waiting for the admin service`,
      },
      504,
    );
  }
  if (err instanceof AdminMetricsClientError) {
    console.error(`[metrics] adherence ${what} failed: ${err.message}`);
    return c.json({ error: "adherence not available" }, 502);
  }
  return handleQueryError(c, err);
}

/**
 * The admin adherence reads take one repo, one command and one agent. Returns
 * the admin filters and the `meta.filters` echo, or a 400 message.
 */
function adherenceFilters(q: {
  repo?: string | string[];
  command?: string;
  agent?: string;
}):
  | {
      filters: { repo?: string; command?: string; agent?: string };
      meta: {
        filters?: { repo?: string[]; command?: string; agent?: string };
      };
    }
  | { error: string } {
  const repos = repoFilterOf(q.repo);
  if (repos && repos.length > 1) {
    return { error: "the adherence reads take one repo at a time" };
  }
  const repo = repos?.[0];
  const filters = {
    ...(repo ? { repo } : {}),
    ...(q.command ? { command: q.command } : {}),
    ...(q.agent ? { agent: q.agent } : {}),
  };
  return {
    filters,
    meta: Object.keys(filters).length
      ? {
          filters: {
            ...(repo ? { repo: [repo] } : {}),
            ...(q.command ? { command: q.command } : {}),
            ...(q.agent ? { agent: q.agent } : {}),
          },
        }
      : {},
  };
}

/** Error text for a half-open or invalid custom range, else null. */
function rangeProblem(
  from?: string,
  to?: string,
  opts?: { allowOneDay?: boolean },
): string | null {
  if ((from && !to) || (!from && to)) {
    return "custom range requires both from and to";
  }
  return from && to ? validateCustomRange(from, to, undefined, opts) : null;
}

function makeAdherenceTrendHandler(
  provider: MetricsProvider,
): AppHandler<typeof adherenceTrendRoute> {
  return async (c) => {
    const q = c.req.valid("query");
    const bad = rangeProblem(q.from, q.to);
    if (bad) return c.json({ error: bad }, 400);
    const f = adherenceFilters(q);
    if ("error" in f) return c.json({ error: f.error }, 400);
    const read = provider.adherenceTrend?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!read) return c.json({ error: "adherence trend not supported" }, 501);

    const startMs = Date.now();
    try {
      const result = await read(
        scope,
        resolveDateRange(q.preset, q.from, q.to),
        {
          ...f.filters,
          bucket: q.groupBy,
        },
      );
      return c.json(
        wrapResponse(result, {
          dateRange: resolveDateRangeForMeta(q.preset, q.from, q.to),
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
          ...f.meta,
        }),
        200,
      );
    } catch (err) {
      return adherenceReadError(c, "trend", err);
    }
  };
}

function makeAdherenceCompareHandler(
  provider: MetricsProvider,
): AppHandler<typeof adherenceCompareRoute> {
  return async (c) => {
    const q = c.req.valid("query");
    const bad = rangeProblem(q.from, q.to);
    if (bad) return c.json({ error: bad }, 400);
    const f = adherenceFilters(q);
    if ("error" in f) return c.json({ error: f.error }, 400);
    const read = provider.adherenceCompare?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!read) return c.json({ error: "adherence compare not supported" }, 501);

    // The admin default baseline is the same length just before; stating it
    // here keeps it on the LA-day boundaries meta.compare reports.
    const dateRangeMeta = resolveDateRangeForMeta(q.preset, q.from, q.to);
    const cmp = previousComparison(dateRangeMeta);
    const startMs = Date.now();
    try {
      const result = await read(
        scope,
        resolveDateRange(q.preset, q.from, q.to),
        {
          ...f.filters,
          baseline: cmp.range,
          minRuns: q.minRuns,
        },
      );
      return c.json(
        wrapResponse(result, {
          dateRange: dateRangeMeta,
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
          compare: cmp.meta,
          ...f.meta,
        }),
        200,
      );
    } catch (err) {
      return adherenceReadError(c, "compare", err);
    }
  };
}

function makeAdherenceSkippedHandler(
  provider: MetricsProvider,
): AppHandler<typeof adherenceSkippedRoute> {
  return async (c) => {
    const q = c.req.valid("query");
    const bad = rangeProblem(q.from, q.to, { allowOneDay: true });
    if (bad) return c.json({ error: bad }, 400);
    const f = adherenceFilters(q);
    if ("error" in f) return c.json({ error: f.error }, 400);
    const read = provider.adherenceSkipped?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!read) return c.json({ error: "adherence skipped not supported" }, 501);

    const startMs = Date.now();
    try {
      const result = await read(
        scope,
        resolveDateRange(q.preset, q.from, q.to),
        {
          ...f.filters,
          limit: q.limit,
          offset: q.offset,
        },
      );
      return c.json(
        wrapResponse(result, {
          dateRange: resolveDateRangeForMeta(q.preset, q.from, q.to),
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
          ...f.meta,
        }),
        200,
      );
    } catch (err) {
      return adherenceReadError(c, "skipped steps", err);
    }
  };
}

function makeAdherenceRunsHandler(
  provider: MetricsProvider,
): AppHandler<typeof adherenceRunsRoute> {
  return async (c) => {
    const q = c.req.valid("query");
    const bad = rangeProblem(q.from, q.to);
    if (bad) return c.json({ error: bad }, 400);
    const read = provider.adherenceItemRuns?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!read) return c.json({ error: "adherence runs not supported" }, 501);

    // No range stated = the item's whole history.
    const ranged = q.preset !== undefined || q.from !== undefined;
    const startMs = Date.now();
    try {
      const result = await read(
        scope,
        ranged ? resolveDateRange(q.preset, q.from, q.to) : undefined,
        { itemId: q.itemId, command: q.command },
      );
      return c.json(
        wrapResponse(result, {
          dateRange: resolveDateRangeForMeta(q.preset, q.from, q.to),
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
          ...(q.command ? { filters: { command: q.command } } : {}),
        }),
        200,
      );
    } catch (err) {
      return adherenceReadError(c, "runs", err);
    }
  };
}

// ─── /metrics/runs/summary ────────────────────────────────────────────────

function makeRunsSummaryHandler(
  provider: MetricsProvider,
): AppHandler<typeof runsSummaryRoute> {
  return async (c) => {
    const noRepo = rejectRepoFilter(c, "/metrics/runs/summary");
    if (noRepo) return noRepo;
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const summary = provider.runsSummary?.bind(provider);
    const scope = accountOnly(c.get("accountId"));
    if (!summary) {
      return c.json({ error: "run summary not supported" }, 501);
    }

    const startMs = Date.now();
    try {
      const result = await summary(scope, resolveDateRange(preset, from, to));
      return c.json(
        wrapResponse(result, {
          dateRange: resolveDateRangeForMeta(preset, from, to),
          generatedAt: new Date().toISOString(),
          queryTimeMs: Date.now() - startMs,
          ...accountMeta(c),
        }),
        200,
      );
    } catch (err) {
      if (err instanceof AdminMetricsTimeoutError) {
        console.error(`[metrics] run summary timed out: ${err.message}`);
        return c.json(
          { error: "run summary timed out waiting for the admin service" },
          504,
        );
      }
      if (err instanceof AdminMetricsClientError) {
        console.error(`[metrics] run summary failed: ${err.message}`);
        return c.json({ error: "run summary not available" }, 502);
      }
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/merged-prs (POM-2.1) ────────────────────────────────────────

const ORIGIN_KEYS = [
  "shipwright",
  "ci",
  "dependency_bot",
  "human",
  "unknown",
] as const;

function zeroByOrigin(): Record<(typeof ORIGIN_KEYS)[number], number> {
  return {
    shipwright: 0,
    ci: 0,
    dependency_bot: 0,
    human: 0,
    unknown: 0,
  };
}

/** Repo totals and the per-period trend from one merged-PRs-by-repo result. */
function aggregateMergedPrs(result: HogQLResult) {
  const repoIdx = result.columns.indexOf("repo");
  const originIdx = result.columns.indexOf("origin");
  const periodIdx = result.columns.indexOf("period");
  const countIdx = result.columns.indexOf("count");
  // Commits-per-PR aggregation (CPP-1.3) — indices default to -1 (and
  // toNum(-1-indexed undefined) reads as 0) for any provider double that
  // hasn't been updated to emit these columns, so an older fixture still
  // resolves to the correct "no qualifying PRs" → null outcome.
  const commitSumIdx = result.columns.indexOf("commitSum");
  const qualifyingCountIdx = result.columns.indexOf("qualifyingCount");
  const docsRefreshSumIdx = result.columns.indexOf("docsRefreshSum");
  const reviewPatchSumIdx = result.columns.indexOf("reviewPatchSum");
  const ciFixSumIdx = result.columns.indexOf("ciFixSum");
  const implementationSumIdx = result.columns.indexOf("implementationSum");

  const repoTotals = new Map<
    string,
    Record<(typeof ORIGIN_KEYS)[number], number>
  >();
  const trendByKey = new Map<
    string,
    {
      period: string;
      repo: string;
      byOrigin: Record<(typeof ORIGIN_KEYS)[number], number>;
    }
  >();
  const repoCommitAgg = new Map<
    string,
    {
      commitSum: number;
      qualifyingCount: number;
      docsRefreshSum: number;
      reviewPatchSum: number;
      ciFixSum: number;
      implementationSum: number;
    }
  >();

  for (const raw of result.results) {
    const row = raw as unknown[];
    const repo = String(row[repoIdx]);
    const originRaw = String(row[originIdx]);
    const origin = (ORIGIN_KEYS as readonly string[]).includes(originRaw)
      ? (originRaw as (typeof ORIGIN_KEYS)[number])
      : "unknown";
    const period = String(row[periodIdx]);
    const count = toNum(row[countIdx]);

    const repoBucket = repoTotals.get(repo) ?? zeroByOrigin();
    repoBucket[origin] += count;
    repoTotals.set(repo, repoBucket);

    const trendKey = `${period}\0${repo}`;
    const trendEntry = trendByKey.get(trendKey) ?? {
      period,
      repo,
      byOrigin: zeroByOrigin(),
    };
    trendEntry.byOrigin[origin] += count;
    trendByKey.set(trendKey, trendEntry);

    const commitAgg = repoCommitAgg.get(repo) ?? {
      commitSum: 0,
      qualifyingCount: 0,
      docsRefreshSum: 0,
      reviewPatchSum: 0,
      ciFixSum: 0,
      implementationSum: 0,
    };
    commitAgg.commitSum += toNum(row[commitSumIdx]);
    commitAgg.qualifyingCount += toNum(row[qualifyingCountIdx]);
    commitAgg.docsRefreshSum += toNum(row[docsRefreshSumIdx]);
    commitAgg.reviewPatchSum += toNum(row[reviewPatchSumIdx]);
    commitAgg.ciFixSum += toNum(row[ciFixSumIdx]);
    commitAgg.implementationSum += toNum(row[implementationSumIdx]);
    repoCommitAgg.set(repo, commitAgg);
  }

  const repos = [...repoTotals.entries()]
    .map(([repo, byOrigin]) => {
      const commitAgg = repoCommitAgg.get(repo);
      const qualifyingCount = commitAgg?.qualifyingCount ?? 0;
      const avgCommitCount =
        qualifyingCount > 0 && commitAgg
          ? commitAgg.commitSum / qualifyingCount
          : null;
      const commitBreakdown =
        qualifyingCount > 0 && commitAgg
          ? {
              docsRefresh: commitAgg.docsRefreshSum / qualifyingCount,
              reviewPatch: commitAgg.reviewPatchSum / qualifyingCount,
              ciFix: commitAgg.ciFixSum / qualifyingCount,
              implementation: commitAgg.implementationSum / qualifyingCount,
            }
          : null;
      return {
        repo,
        total: Object.values(byOrigin).reduce((a, b) => a + b, 0),
        byOrigin,
        avgCommitCount,
        commitBreakdown,
      };
    })
    .sort((a, b) => a.repo.localeCompare(b.repo));

  const trend = [...trendByKey.values()].sort((a, b) =>
    a.period === b.period
      ? a.repo.localeCompare(b.repo)
      : a.period.localeCompare(b.period),
  );
  return { repos, trend };
}

type MergedPrsRepoRow = ReturnType<typeof aggregateMergedPrs>["repos"][number];

/** Change in merged PRs overall, per origin and per repo (a repo in either period). */
function mergedPrsChange(
  current: readonly MergedPrsRepoRow[],
  previous: readonly MergedPrsRepoRow[],
): {
  total: Change;
  byOrigin: Record<string, Change>;
  repos: { repo: string; total: Change }[];
} {
  const sumOrigins = (rows: readonly MergedPrsRepoRow[]) => {
    const out: Record<string, number> = { ...zeroByOrigin() };
    for (const r of rows) for (const k of ORIGIN_KEYS) out[k] += r.byOrigin[k];
    return out;
  };
  const cur = sumOrigins(current);
  const prev = sumOrigins(previous);
  const sum = (rows: readonly MergedPrsRepoRow[]) =>
    rows.reduce((n, r) => n + r.total, 0);
  const totals = (rows: readonly MergedPrsRepoRow[]) =>
    new Map(rows.map((r) => [r.repo, r.total]));
  const curTotals = totals(current);
  const prevTotals = totals(previous);
  const repoNames = [
    ...new Set([...curTotals.keys(), ...prevTotals.keys()]),
  ].sort((a, b) => a.localeCompare(b));
  return {
    total: changeOf(sum(current), sum(previous)),
    byOrigin: compareFigures(cur, prev, ORIGIN_KEYS),
    repos: repoNames.map((repo) => ({
      repo,
      total: changeOf(curTotals.get(repo) ?? 0, prevTotals.get(repo) ?? 0),
    })),
  };
}

function makeMergedPrsHandler(
  provider: MetricsProvider,
): AppHandler<typeof mergedPrsRoute> {
  return async (c) => {
    const { preset, from, to, groupBy, compare } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }

    const dateRange = resolveDateRange(preset, from, to);
    const dateRangeMeta = resolveDateRangeForMeta(preset, from, to);
    const repoFilter = requestRepos(c);
    const startMs = Date.now();

    try {
      const result = await provider.query({
        ...readScope(c, repoFilter),
        kind: "mergedPrsByRepo",
        range: dateRange,
        groupBy,
      });

      const { repos, trend } = aggregateMergedPrs(result);
      let comparison: Record<string, unknown> = {};
      let compareMeta: Record<string, unknown> = {};
      if (compare) {
        const cmp = previousComparison(dateRangeMeta);
        const previousResult = await provider.query({
          ...readScope(c, repoFilter),
          kind: "mergedPrsByRepo",
          range: cmp.range,
          groupBy,
        });
        const previous = aggregateMergedPrs(previousResult);
        comparison = {
          previous: {
            from: cmp.meta.previous.from,
            to: cmp.meta.previous.to,
            ...previous,
          },
          change: mergedPrsChange(repos, previous.repos),
        };
        compareMeta = { compare: cmp.meta };
      }

      return c.json(
        wrapResponse(
          {
            from: dateRangeMeta.from,
            to: dateRangeMeta.to,
            groupBy,
            repos,
            trend,
            ...comparison,
          },
          {
            dateRange: dateRangeMeta,
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
            ...compareMeta,
            ...filtersMeta(repoFilter),
          },
        ),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

// ─── /metrics/coverage (CVT-3.1) ──────────────────────────────────────────

function makeCoverageHandler(
  provider: MetricsProvider,
): AppHandler<typeof coverageRoute> {
  return async (c) => {
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }

    const dateRangeMeta = resolveDateRangeForMeta(preset, from, to);
    const repoFilter = requestRepos(c);
    const startMs = Date.now();
    try {
      const result = await provider.query({
        ...readScope(c, repoFilter),
        kind: "coverage",
        range: resolveDateRange(preset, from, to),
      });
      const col = (name: string) => result.columns.indexOf(name);
      const idx = {
        kind: col("kind"),
        repo: col("repo"),
        commitSha: col("commitSha"),
        measuredAt: col("measuredAt"),
        linesPct: col("linesPct"),
        branchesPct: col("branchesPct"),
        functionsPct: col("functionsPct"),
        deltaVsPrevious: col("deltaVsPrevious"),
        stale: col("stale"),
      };

      const repos = [];
      const trend = [];
      for (const raw of result.results) {
        const row = raw as unknown[];
        const base = {
          repo: String(row[idx.repo]),
          commitSha: String(row[idx.commitSha]),
          measuredAt: String(row[idx.measuredAt]),
          linesPct: toNum(row[idx.linesPct]),
        };
        if (row[idx.kind] === "trend") {
          trend.push(base);
        } else {
          repos.push({
            repo: base.repo,
            linesPct: base.linesPct,
            branchesPct: toNumOrNull(row[idx.branchesPct]),
            functionsPct: toNumOrNull(row[idx.functionsPct]),
            commitSha: base.commitSha,
            measuredAt: base.measuredAt,
            deltaVsPrevious: toNumOrNull(row[idx.deltaVsPrevious]),
            stale: row[idx.stale] === true,
          });
        }
      }

      const nowIso = new Date().toISOString();
      return c.json(
        wrapResponse(
          { repos, trend },
          {
            dateRange: dateRangeMeta,
            generatedAt: nowIso,
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
            ...filtersMeta(repoFilter),
          },
        ),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

/**
 * This request's read scope: its account selection (a single account, or all
 * accounts as null; undefined on routes without the /metrics/* account
 * middleware, i.e. the public surface, which keeps the provider's own account)
 * and its repo filter. Reads that are not repo-scoped use accountOnly().
 */
function readScope(
  c: { get: (key: "accountId") => string | null | undefined },
  repos?: readonly string[],
): Scope {
  return scopeOf(c.get("accountId"), repos);
}

/**
 * Echo of the account the request was scoped to. Empty on routes without the
 * /metrics/* account middleware (the public surface), so public envelopes are
 * unchanged.
 */
function accountMeta(c: {
  get: (key: "accountId") => string | null | undefined;
}): { accountId?: string | null } {
  const accountId = c.get("accountId");
  return accountId === undefined ? {} : { accountId };
}

// ─── /metrics/accounts and /metrics/me ───────────────────────────────────────

const AccountListItemSchema = z.object({ id: z.string(), name: z.string() });

const qualityStatusRoute = createRoute({
  method: "get",
  path: "/metrics/quality/status",
  summary: "Quality tab: switch status",
  description:
    "Answers `{ enabled: true }` while the Quality tab switch is on (the route is not mounted otherwise). Authenticated like every /metrics/* route.",
  responses: {
    200: {
      description: "Quality tab is enabled",
      content: {
        "application/json": { schema: z.object({ enabled: z.literal(true) }) },
      },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const accountsRoute = createRoute({
  method: "get",
  path: "/metrics/accounts",
  summary: "Accounts the caller may see",
  description:
    "The id and name of each account the caller may read: every account for an API key, bearer token or platform admin session; only their own for an owner or member session.",
  responses: {
    200: {
      description: "Visible accounts",
      content: {
        "application/json": {
          schema: z.object({ accounts: z.array(AccountListItemSchema) }),
        },
      },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "No account access",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const meRoute = createRoute({
  method: "get",
  path: "/metrics/me",
  summary: "The caller's identity and visible accounts",
  description:
    "User id, email, platform-admin flag and allowed accounts for the session cookie's user. An API key may pass `userId` to get the same for that user, resolved by membership only (`isPlatformAdmin` is always false and a user without membership, platform admins included, has no accounts); without it the identity fields are null and the accounts are all of them. A session ignores `userId`.",
  request: { query: z.object({ userId: z.string().optional() }) },
  responses: {
    200: {
      description: "Caller identity",
      content: {
        "application/json": {
          schema: z.object({
            userId: z.string().nullable(),
            email: z.string().nullable(),
            isPlatformAdmin: z.boolean(),
            accounts: z.array(AccountListItemSchema),
          }),
        },
      },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Unknown user",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

/**
 * The request's repeatable `repo` filter as a list, or undefined when none was
 * sent. Read from the raw query so routes that declare no `repo` parameter see
 * it too (see rejectRepoFilter).
 */
function requestRepos(c: {
  req: { queries: (key: string) => string[] | undefined };
}): string[] | undefined {
  return repoFilterOf(c.req.queries("repo"));
}

/**
 * The comparison for `compare=previous`: the equal-length period immediately
 * before the resolved range, as the provider's date range and as the `meta`
 * the response states. Periods are inclusive LA days, like every range here.
 */
function previousComparison(current: { from: string; to: string }): {
  range: DateRange;
  meta: {
    mode: "previous";
    current: { from: string; to: string };
    previous: { from: string; to: string };
  };
} {
  const prev = previousPeriod(
    laDateString(new Date(current.from)),
    laDateString(new Date(current.to)),
  );
  const resolved = resolveDateRangeForMeta(undefined, prev.from, prev.to);
  return {
    range: prev,
    meta: {
      mode: "previous",
      current: { from: current.from, to: current.to },
      previous: { from: resolved.from, to: resolved.to },
    },
  };
}

/** A bare `meta` object carrying only the applied filters. */
function filtersOnly(repos: readonly string[]): {
  filters: { repo: string[] };
} {
  return { filters: { repo: [...repos] } };
}

/** `result` with the applied repo filter added to its `meta`; unchanged without one. */
function withFilters<T extends { meta: object }>(
  result: T,
  repos: readonly string[] | undefined,
): T {
  return repos
    ? { ...result, meta: { ...result.meta, ...filtersOnly(repos) } }
    : result;
}

/** `meta.filters` for a request that carried a repo filter; empty otherwise. */
function filtersMeta(repos: readonly string[] | undefined): {
  filters?: { repo: string[] };
} {
  return repos ? { filters: { repo: [...repos] } } : {};
}

/**
 * The 400 for a `repo` filter sent to a route whose records carry no repo (the
 * answer is fleet-wide or per cron/command), so it is never silently ignored.
 * Returns null when no filter was sent.
 */
function rejectRepoFilter(
  c: {
    req: { queries: (key: string) => string[] | undefined };
    json: (v: { error: string }, s: 400) => Response;
  },
  path: string,
): Response | null {
  if (!c.req.queries("repo")?.length) return null;
  return c.json(
    {
      error: `${path} has no repo dimension; the repo filter is not supported on this route`,
    },
    400,
  );
}

/**
 * JSON data routes (path without the `/public` prefix) that accept `compare`
 * and `groupBy`. A route in `DATA_ROUTES` but not in these sets answers 400 to
 * the parameter instead of ignoring it, as the repo filter does.
 */
const COMPARE_ROUTES = new Set([
  "/metrics/summary",
  "/metrics/merged-prs",
  "/metrics/quality/perfect-pr",
  "/metrics/quality/adherence/compare",
]);
const GROUP_BY_ROUTES = new Set([
  "/metrics/trends",
  "/metrics/merged-prs",
  "/metrics/quality/perfect-pr",
  "/metrics/quality/adherence/trend",
]);
const DATA_ROUTES = new Set([
  "/metrics/summary",
  "/metrics/trends",
  "/metrics/features",
  "/metrics/merged-prs",
  "/metrics/coverage",
  "/metrics/pr-outcomes",
  "/metrics/system-crons",
  "/metrics/readiness",
  "/metrics/readiness/catalogue",
  "/metrics/quality/plan",
  "/metrics/quality/stages",
  "/metrics/quality/perfect-pr",
  "/metrics/quality/adherence",
  "/metrics/quality/adherence/trend",
  "/metrics/quality/adherence/compare",
  "/metrics/quality/adherence/skipped",
  "/metrics/quality/adherence/runs",
  "/metrics/quality/sibling-usefulness",
  "/metrics/quality/reviewers",
  "/metrics/quality/blocks",
]);

/**
 * Middleware answering 400 to `compare` on a route with no rate or count and
 * to `groupBy` on a route with no trend. Mount it after auth so a caller who
 * is not allowed in gets 401, not a hint about the route.
 */
const rejectUnsupportedParams = createMiddleware(async (c, next) => {
  const path = c.req.path.replace(/^.*?(?=\/metrics\/)/, "");
  if (DATA_ROUTES.has(path)) {
    if (c.req.query("compare") !== undefined && !COMPARE_ROUTES.has(path)) {
      return c.json(
        {
          error: `${path} has no rate or count to compare; the compare parameter is not supported on this route`,
        },
        400,
      );
    }
    if (c.req.query("groupBy") !== undefined && !GROUP_BY_ROUTES.has(path)) {
      return c.json(
        {
          error: `${path} has no trend; the groupBy parameter is not supported on this route`,
        },
        400,
      );
    }
  }
  return next();
});

// ─── Handler factory ─────────────────────────────────────────────────────────

export function createMetricsApp(
  apiKeys: Map<string, Caller>,
  accountsClient: AccountsClient,
  deps?: MetricsDeps,
): OpenAPIHono<AuthEnv> {
  const provider = deps?.provider;
  if (!provider) {
    throw new Error(
      "[metrics-api] MetricsDeps.provider is required — no fallback provider is configured",
    );
  }

  const sessionSecret =
    deps?.sessionSecret ?? process.env.SHIPWRIGHT_SESSION_SECRET ?? "";
  const consoleSessions = deps?.consoleSessions ?? unconfiguredConsoleSessions;
  const requireOwnerRole = deps?.requireOwnerRole ?? false;
  if (requireOwnerRole) {
    console.warn(
      "[metrics] METRICS_REQUIRE_OWNER_ROLE is enabled — the viewer role is resolved through POST /principals/lookup on your accountsClient URL (platform admin).",
    );
  }
  const offlineMode = deps?.offlineMode ?? false;
  const dashboardDevAuth = deps?.dashboardDevAuth ?? false;
  const basePath = deps?.basePath ?? process.env.METRICS_BASE_PATH ?? "";
  const adminBaseUrl =
    deps?.adminBaseUrl ?? process.env.METRICS_ADMIN_APP_URL ?? "";
  const qualityTabEnabled = deps?.qualityTabEnabled ?? false;

  const app = new OpenAPIHono<AuthEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const issues = result.error.issues;
        const message = issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join(", ");
        return c.json({ error: message }, 400);
      }
    },
  });

  // Only mounted when SENTRY_DSN is set — a complete no-op otherwise, matching
  // the app's behavior with Sentry absent. See task-store/src/app.ts for the
  // rationale on this being the sole `Sentry.init` call site for the request
  // lifecycle when Sentry is enabled.
  const sentryInitOptions = buildSentryInitOptions({ service: "metrics" });
  if (sentryInitOptions) {
    app.use("*", sentry(app, sentryInitOptions));
  }

  app.onError(makeOnError("metrics", deps?.sentryClient));

  // Health check — no auth required
  app.get("/health", (c) => c.json({ status: "ok" }, 200));

  // /metrics/* — accepts bearer token OR session cookie; returns 401 JSON on failure.
  app.use(
    "/metrics/*",
    dashboardDevAuth
      ? createMiddleware<AuthEnv>(async (c, next) => {
          c.set("caller", { name: "dev-auth", scope: "*" });
          return next();
        })
      : createCombinedAuthMiddleware(
          apiKeys,
          sessionSecret,
          consoleSessions,
          accountsClient,
          requireOwnerRole,
        ),
  );

  // Resolve the caller's allowed accounts and validate `?accountId=` / `?account=` (400
  // unknown, 403 outside the set). Runs after auth, so the METRICS_REQUIRE_OWNER_ROLE
  // gate still applies first. Bearer / dev-auth callers have no sessionUser
  // and keep all accounts.
  app.use("/metrics/*", async (c, next) => {
    const session = c.get("sessionUser");
    let allowed: AllowedAccounts;
    try {
      allowed = await resolveAllowedAccounts(
        session ? { kind: "session", ...session } : { kind: "bearer" },
        accountsClient,
      );
      c.set("allowedAccounts", allowed);
      c.set(
        "accountId",
        await resolveAccountSelectionWithCookie(
          allowed,
          {
            accountId: c.req.query("accountId"),
            account: c.req.query("account"),
          },
          // The selector cookie is a browser-session affordance for platform
          // admins; bearer callers never inherit it.
          session ? getCookie(c, ACCOUNT_COOKIE) : undefined,
          () => accountsClient.listAccounts(),
        ),
      );
    } catch (err) {
      if (err instanceof AccountSelectionError) {
        return c.json({ error: err.message }, err.status);
      }
      if (err instanceof ApiError) {
        return c.json({ error: err.message }, 403);
      }
      throw err;
    }
    return next();
  });

  // Quality routes guard: while the switch is off nothing about quality is
  // served. Runs after auth: an unauthenticated caller gets 401 as on every
  // other /metrics/* path, an authenticated one gets 404.
  if (!qualityTabEnabled) {
    for (const prefix of QUALITY_ROUTE_PREFIXES) {
      for (const path of [prefix, `${prefix}/*`]) {
        app.use(path, async (c) => c.json({ error: "Not found" }, 404));
      }
    }
  }

  // compare/groupBy on a route without a rate/count or trend: 400, after auth.
  app.use("/metrics/*", rejectUnsupportedParams);

  // Access rule for every /metrics/* route: the caller must hold a `*`-scope
  // bearer token (or dev auth) or an OWNER session
  // (the owner-role check lives in createCombinedAuthMiddleware when
  // METRICS_REQUIRE_OWNER_ROLE is on). Scoped tokens are already 403'd there;
  // this check restates the rule at the route so a route mounted without that
  // middleware fails closed instead of serving. Account scoping
  // (`allowedAccounts` / `accountId`) is applied by the /metrics/* middleware
  // above and asserted by route-auth-sweep.smoke.test.ts.
  const metricsPolicy = {
    kind: "custom" as const,
    check: assertMetricsCaller,
    justification:
      "Mixed auth: `*`-scope bearer token OR session (owner role when METRICS_REQUIRE_OWNER_ROLE is on); account scope applied by middleware on /metrics/*",
  };

  // ─── /metrics/accounts, /metrics/me ───────────────────────────────
  const visibleAccounts = async (allowed: AllowedAccounts) => {
    const all = (await accountsClient.listAccounts()).map(({ id, name }) => ({
      id,
      name,
    }));
    return allowed.kind === "all"
      ? all
      : all.filter((a) => a.id === allowed.accountId);
  };

  registerWithAuthz(app, accountsRoute, metricsPolicy, async (c) => {
    const allowed = c.get("allowedAccounts");
    if (!allowed) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ accounts: await visibleAccounts(allowed) }, 200);
  });

  registerWithAuthz(app, meRoute, metricsPolicy, async (c) => {
    const session = c.get("sessionUser");
    const allowed = c.get("allowedAccounts");
    if (!allowed) return c.json({ error: "Unauthorized" }, 401);
    if (session) {
      return c.json(
        {
          userId: session.userId,
          email: session.email,
          isPlatformAdmin: session.isAdmin,
          accounts: await visibleAccounts(allowed),
        },
        200,
      );
    }
    const { userId } = c.req.valid("query");
    if (!userId) {
      return c.json(
        {
          userId: null,
          email: null,
          isPlatformAdmin: false,
          accounts: await visibleAccounts(allowed),
        },
        200,
      );
    }
    const principal = await accountsClient.lookupPrincipal(userId);
    if (!principal) return c.json({ error: "Unknown user" }, 404);
    // POST /principals/lookup carries no platform-admin flag, so a looked-up
    // user is resolved by membership only: isPlatformAdmin is always false and
    // a user without membership (platform admins included) has no accounts.
    let userAllowed: AllowedAccounts | null = null;
    try {
      userAllowed = await resolveAllowedAccounts(
        { kind: "session", userId, isAdmin: false },
        accountsClient,
      );
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
    return c.json(
      {
        userId: principal.id,
        email: principal.email ?? null,
        isPlatformAdmin: false,
        accounts: userAllowed ? await visibleAccounts(userAllowed) : [],
      },
      200,
    );
  });

  // ─── /metrics/summary, /trends, /features ─────────────────────────
  // Provider-bound handlers (shared with the public app via the make* factories).

  const handleSummary = makeSummaryHandler(provider);
  const handleTrends = makeTrendsHandler(provider);
  const handleFeatures = makeFeaturesHandler(provider);

  registerWithAuthz(app, summaryRoute, metricsPolicy, handleSummary);
  registerWithAuthz(app, trendsRoute, metricsPolicy, handleTrends);
  registerWithAuthz(app, featuresRoute, metricsPolicy, handleFeatures);
  registerWithAuthz(
    app,
    mergedPrsRoute,
    metricsPolicy,
    makeMergedPrsHandler(provider),
  );
  registerWithAuthz(
    app,
    coverageRoute,
    metricsPolicy,
    makeCoverageHandler(provider),
  );
  registerWithAuthz(
    app,
    readinessRoute,
    metricsPolicy,
    makeReadinessHandler(provider),
  );
  registerWithAuthz(
    app,
    readinessCatalogueRoute,
    metricsPolicy,
    makeReadinessCatalogueHandler(provider),
  );
  registerWithAuthz(
    app,
    prOutcomesRoute,
    metricsPolicy,
    makePrOutcomesHandler(provider),
  );
  registerWithAuthz(
    app,
    systemCronsRoute,
    metricsPolicy,
    makeSystemCronsHandler(provider),
  );
  registerWithAuthz(
    app,
    runsSummaryRoute,
    metricsPolicy,
    makeRunsSummaryHandler(provider),
  );

  // Quality routes: only registered while the switch is on (the guard above
  // answers 404 otherwise). The status route gives the guard and the auth
  // sweep something minimal to hit; the data routes sit next to it.
  if (qualityTabEnabled) {
    registerWithAuthz(
      app,
      perfectPrRoute,
      metricsPolicy,
      makePerfectPrHandler(provider),
    );
    registerWithAuthz(
      app,
      siblingUsefulnessRoute,
      metricsPolicy,
      makeSiblingUsefulnessHandler(provider),
    );
    registerWithAuthz(
      app,
      stagesRoute,
      metricsPolicy,
      makeStagesHandler(provider),
    );
    registerWithAuthz(app, qualityStatusRoute, metricsPolicy, async (c) =>
      c.json({ enabled: true as const }, 200),
    );
    registerWithAuthz(
      app,
      reviewersRoute,
      metricsPolicy,
      makeReviewersHandler(provider),
    );
    registerWithAuthz(
      app,
      blocksRoute,
      metricsPolicy,
      makeBlocksHandler(provider),
    );
    registerWithAuthz(
      app,
      adherenceRoute,
      metricsPolicy,
      makeAdherenceHandler(provider),
    );
    registerWithAuthz(
      app,
      adherenceTrendRoute,
      metricsPolicy,
      makeAdherenceTrendHandler(provider),
    );
    registerWithAuthz(
      app,
      adherenceCompareRoute,
      metricsPolicy,
      makeAdherenceCompareHandler(provider),
    );
    registerWithAuthz(
      app,
      adherenceSkippedRoute,
      metricsPolicy,
      makeAdherenceSkippedHandler(provider),
    );
    registerWithAuthz(
      app,
      adherenceRunsRoute,
      metricsPolicy,
      makeAdherenceRunsHandler(provider),
    );
    registerWithAuthz(
      app,
      backToThePlanRoute,
      metricsPolicy,
      makeBackToThePlanHandler(provider),
    );
  }

  // ─── CSV exports: session-only, fresh reads, 404 on the public surface ────
  registerExportRoutes(app, {
    provider,
    accountsClient,
    exportSessionGuard: createExportSessionGuard({
      offlineMode,
      dashboardDevAuth,
    }),
    qualityTabEnabled,
  });

  // ─── Dashboard static files ───────────────────────────────────────────────

  const dashboardDir = deps?.dashboardDir ?? join(import.meta.dir, "dashboard");

  const STATIC_FILES: Record<
    string,
    { contentType: string; file: string; cache?: string; dir?: string }
  > = {
    "/dashboard/styles.css": {
      contentType: "text/css; charset=utf-8",
      file: "styles.css",
      cache: "public, max-age=3600",
    },
    "/dashboard/app.js": {
      contentType: "application/javascript; charset=utf-8",
      file: "app.js",
    },
    "/dashboard/chart.js": CHART_JS_ASSET,
  };

  if (!offlineMode && !dashboardDevAuth) {
    // `/dashboard/*` also matches `/dashboard`: one registration gates both
    // and asks the console once per request.
    app.use(
      "/dashboard/*",
      createSessionMiddleware(sessionSecret, consoleSessions),
    );
  }

  app.get("/dashboard", async (c) => {
    // `tab` falls back to Operations when missing, unknown or unavailable
    // (Quality is only available with its switch on). The range lives in the
    // URL so it survives reload.
    const tabs = buildDashboardTabs(qualityTabEnabled);
    const pageView = {
      tabs,
      activeTab: resolveActiveTab(c.req.query("tab"), tabs),
      range: parseRange(c.req.query("range")),
    };
    if (offlineMode || dashboardDevAuth) {
      const body = renderDashboardPage({
        userName: offlineMode ? "Offline User" : "Dev User",
        isOwner: true,
        audience: "member",
        ...pageView,
        basePath,
        adminBaseUrl,
      });
      return new Response(body, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    const sessionToken = getCookie(c, SESSION_COOKIE);
    let userName = "Unknown";
    let userId: string | undefined;
    let jwtIsAdmin = false;
    if (sessionToken && sessionSecret) {
      try {
        const p = (await verify(
          sessionToken,
          sessionSecret,
          "HS256",
        )) as Record<string, unknown>;
        if (typeof p.userId === "string" && p.userId) {
          userId = p.userId;
        }
        jwtIsAdmin = p.isAdmin === true;
        if (typeof p.name === "string" && p.name) {
          userName = p.name;
        } else if (typeof p.email === "string" && p.email) {
          userName = p.email;
        }
      } catch {
        // Session middleware already validated — this shouldn't fail
      }
    }

    // Settings link is cosmetic (/admin/settings enforces access itself):
    // show it only for admins (session isAdmin claim) or OWNER-role users.
    // No resolvable signal → hidden.
    let principal: PrincipalRecord | undefined;
    if (accountsClient && userId && (requireOwnerRole || !jwtIsAdmin)) {
      try {
        const found = await accountsClient.lookupPrincipal(userId);
        if (found) {
          principal = found;
        } else if (requireOwnerRole) {
          // Unknown user: the old per-user lookup 404'd and threw.
          throw new AccountsClientError(404, "user not found");
        }
      } catch (err) {
        if (requireOwnerRole) throw err;
        // Cosmetic lookup failed — leave Settings hidden.
      }
    }
    const isAdminViewer = isAdminAudience(jwtIsAdmin, principal);

    if (requireOwnerRole && accountsClient && userId) {
      if (isDeniedOwnerGatedPage(principal)) {
        const body = renderDashboardPage({
          userName,
          isOwner: false,
          audience: "member",
          ...pageView,
          basePath,
          adminBaseUrl,
        });
        return new Response(body, {
          status: 403,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
    }

    // Platform admins (session isAdmin claim) pick between accounts; owners
    // and members are pinned to their own account and get no picker. A failed
    // list degrades to no picker (the API still defaults to all accounts).
    let accounts: Array<{ id: string; name: string }> | undefined;
    if (jwtIsAdmin && accountsClient) {
      try {
        accounts = await accountsClient.listAccounts();
      } catch {
        accounts = undefined;
      }
    }
    // The account the page renders: an explicit `?account=` / `?accountId=`
    // (kept verbatim so the API answers an unknown one with 400), else the
    // navbar selector's cookie when it names a known account. "all" = null.
    let resolvedAccount: string | null | undefined;
    if (accounts) {
      const explicit = c.req.query("accountId") ?? c.req.query("account");
      const cookie = getCookie(c, ACCOUNT_COOKIE);
      const requested =
        explicit ??
        (cookie && accounts.some((a) => a.id === cookie) ? cookie : undefined);
      resolvedAccount =
        !requested || requested.toLowerCase() === "all" ? null : requested;
    }

    const body = renderDashboardPage({
      userName,
      isOwner: true,
      ...pageView,
      basePath,
      adminBaseUrl,
      audience: isAdminViewer ? "admin" : "member",
      accounts,
      resolvedAccount,
    });
    return new Response(body, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  });

  for (const [path, { contentType, file, cache, dir }] of Object.entries(
    STATIC_FILES,
  )) {
    app.get(path, async (c) => {
      try {
        const body = await Bun.file(join(dir ?? dashboardDir, file)).text();
        const headers: Record<string, string> = { "Content-Type": contentType };
        if (cache) headers["Cache-Control"] = cache;
        return new Response(body, { headers });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return c.json({ error: "Not found" }, 404);
        }
        console.error("Static file error [%s]:", file, err);
        return c.json({ error: "Internal server error" }, 500);
      }
    });
  }

  return app;
}

// ─── Combined auth middleware ─────────────────────────────────────────────────

/**
 * Combined auth middleware for /metrics/* routes.
 * Accepts either a valid Bearer token (service-to-service) OR a valid
 * admin_session cookie (browser dashboard). A cookie is confirmed with the
 * console on every request. Returns 401 JSON on failure (503 when the console
 * cannot answer) so API clients get a machine-readable error rather than a
 * redirect.
 */
function assertMetricsCaller(c: Context<AuthEnv>): void {
  const caller = c.get("caller");
  if (!caller) throw new ForbiddenError("No authenticated caller");
  if (caller.scope !== "*") throw new ForbiddenError("Forbidden");
}

function createCombinedAuthMiddleware(
  apiKeys: Map<string, Caller>,
  sessionSecret: string,
  consoleSessions: ConsoleSessionClient,
  accountsClient?: AccountsClient,
  requireOwnerRole = false,
) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const header = c.req.header("Authorization")?.trim();
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (token) {
      const caller = apiKeys.get(token);
      if (caller) {
        if (caller.scope !== "*") {
          return c.json({ error: "Forbidden" }, 403);
        }
        c.set("caller", caller);
        return next();
      }
    }

    if (sessionSecret) {
      const sessionToken = getCookie(c, SESSION_COOKIE);
      if (sessionToken) {
        try {
          const payload = (await verify(
            sessionToken,
            sessionSecret,
            "HS256",
          )) as Record<string, unknown>;
          const { userId, email } = payload;
          if (
            typeof userId === "string" &&
            userId &&
            typeof email === "string" &&
            email
          ) {
            const status = await consoleSessions.check(sessionToken);
            if (status === "refused") {
              return c.json({ error: "Unauthorized" }, 401);
            }
            if (status === "unavailable") {
              return c.json(
                { error: "Cannot confirm the session with the console" },
                503,
              );
            }
            if (requireOwnerRole && accountsClient) {
              const principal = await accountsClient.lookupPrincipal(userId);
              if (!mayUseOwnerGatedApi(principal)) {
                return c.json({ error: "Forbidden" }, 401);
              }
            }
            c.set("caller", { name: email, scope: "*" });
            c.set("sessionUser", {
              userId,
              email,
              isAdmin: payload.isAdmin === true,
            });
            return next();
          }
        } catch {
          // Invalid JWT — fall through to 401
        }
      }
    }

    return c.json({ error: "Unauthorized" }, 401);
  });
}

// ─── Public (unauthenticated, repo-scoped) metrics surface ───────────────────
//
// PPL-1.2: a parallel read-only surface mounted under /public/*. It reuses the
// same provider-bound handler logic as the authenticated app but:
//   - requires NO auth (every route uses the {kind:"public"} AuthzPolicy)
//   - serves data scoped to a single repo (the injected provider is repo-scoped
//     at construction time — see TaskStoreProvider's `repo` param)
//   - serves no token-usage or queue routes (both 404)
//   - is read-only: no POST/PUT/DELETE routes exist (mutations → 404/405)
//   - serves a read-only dashboard at /public/dashboard

const publicSummaryRoute = createRoute({
  ...summaryRoute,
  path: "/public/metrics/summary",
});
const publicTrendsRoute = createRoute({
  ...trendsRoute,
  path: "/public/metrics/trends",
});
const publicFeaturesRoute = createRoute({
  ...featuresRoute,
  path: "/public/metrics/features",
});
const publicMergedPrsRoute = createRoute({
  ...mergedPrsRoute,
  path: "/public/metrics/merged-prs",
});

const PUBLIC_POLICY = { kind: "public" as const };

/**
 * The pinned Chart.js bundle, served from the installed package so the
 * dashboard shells load no third-party script host. Resolved through the
 * package's public entry point (its `exports` map hides package.json); the
 * UMD build sits beside it in dist/. The library is not sensitive, so the
 * public mount serves it too.
 */
const CHART_JS_ASSET = {
  contentType: "application/javascript; charset=utf-8",
  file: "chart.umd.min.js",
  cache: "public, max-age=86400",
  dir: dirname(require.resolve("chart.js")),
};

/**
 * Build the public, unauthenticated, repo-scoped metrics sub-app.
 *
 * The public surface lives under a `/public` mount: JSON at /public/metrics/*,
 * the read-only dashboard at /public/dashboard, and its client assets at
 * /public/dashboard/{styles.css,app.js}. The dashboard is rendered with its base
 * set to that `/public` mount so the shared client (`app.js`) fetches
 * /public/metrics/* (repo-scoped, no auth) instead of the authenticated
 * /metrics/* endpoints — otherwise the page renders but loads no data.
 *
 * @param provider - a repo-scoped MetricsProvider (built in server.ts with the
 *   configured public repo). All reads are already narrowed to that repo.
 * @param basePath - optional path prefix the whole public mount sits under.
 * @param dashboardDir - directory holding the dashboard static assets
 *   (styles.css, app.js); defaults to the bundled ./dashboard dir.
 * @param sentryClient - optional Sentry client for reporting 5xx and unhandled
 *   errors. Undefined means Sentry is not initialized (SENTRY_DSN unset).
 */
export function createPublicMetricsApp(
  provider: MetricsProvider,
  basePath = "",
  dashboardDir: string = join(import.meta.dir, "dashboard"),
  sentryClient?: ErrorCapturingClient,
  qualityTabEnabled = false,
): OpenAPIHono<AuthEnv> {
  // Base for the public dashboard's assets + client API calls. The public routes
  // are registered literally under "/public/*", so the rendered base must resolve
  // there (e.g. app.js → `${publicBase}/metrics/summary` = /public/metrics/summary).
  const publicBase = `${basePath}/public`;
  const app = new OpenAPIHono<AuthEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const message = result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join(", ");
        return c.json({ error: message }, 400);
      }
    },
  });

  // Only mounted when SENTRY_DSN is set — a complete no-op otherwise, matching
  // the app's behavior with Sentry absent.
  const sentryInitOptions = buildSentryInitOptions({ service: "metrics" });
  if (sentryInitOptions) {
    app.use("*", sentry(app, sentryInitOptions));
  }

  app.onError(makeOnError("metrics", sentryClient));

  app.use("/public/metrics/*", rejectUnsupportedParams);

  // Read-only metric endpoints — no auth, repo-scoped via the injected provider.
  //
  // The handler factories are typed against the authenticated route configs
  // (path "/metrics/*"). The public routes share byte-identical request/response
  // schemas — only the `path` literal differs — so the handler logic is fully
  // compatible. `AppHandler<R>` carries the path only as a phantom type, so each
  // handler is cast to its public route's type. This is the single place the two
  // route families are bridged; the schemas guarantee runtime correctness.
  registerWithAuthz(
    app,
    publicSummaryRoute,
    PUBLIC_POLICY,
    makeSummaryHandler(provider) as unknown as AppHandler<
      typeof publicSummaryRoute
    >,
  );
  registerWithAuthz(
    app,
    publicTrendsRoute,
    PUBLIC_POLICY,
    makeTrendsHandler(provider) as unknown as AppHandler<
      typeof publicTrendsRoute
    >,
  );
  registerWithAuthz(
    app,
    publicFeaturesRoute,
    PUBLIC_POLICY,
    makeFeaturesHandler(provider) as unknown as AppHandler<
      typeof publicFeaturesRoute
    >,
  );

  registerWithAuthz(
    app,
    publicMergedPrsRoute,
    PUBLIC_POLICY,
    makeMergedPrsHandler(provider) as unknown as AppHandler<
      typeof publicMergedPrsRoute
    >,
  );

  // Read-only dashboard variant — pipeline panels only.
  // Rendered with basePath=publicBase so the client fetches /public/metrics/*.
  // Registered for both the bare and trailing-slash paths: a proof-host root
  // redirect lands on "/public/dashboard/" (GKE's ReplacePrefixMatch on "/"
  // appends a slash), and Hono treats the trailing slash as a distinct,
  // otherwise-unmatched route — so without the alias the apex entry 404s.
  const dashboardHandler = () => {
    const body = renderDashboardPage({
      userName: "Public",
      isOwner: false,
      readOnly: true,
      audience: "public",
      basePath: publicBase,
      // Same switch as the signed-in app; a read-only page never renders a bar.
      tabs: buildDashboardTabs(qualityTabEnabled),
    });
    return new Response(body, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  };
  app.get("/public/dashboard", dashboardHandler);
  app.get("/public/dashboard/", dashboardHandler);

  // Dashboard static assets under the public mount, so the read-only page can
  // load its own CSS/JS without reaching the authenticated /dashboard/* routes.
  // Registered at the literal /public/* paths (basePath is the external,
  // proxy-stripped prefix — present only in the rendered URLs, not the routes).
  const PUBLIC_STATIC_FILES: Record<
    string,
    { contentType: string; file: string; cache?: string; dir?: string }
  > = {
    "/public/dashboard/styles.css": {
      contentType: "text/css; charset=utf-8",
      file: "styles.css",
      cache: "public, max-age=3600",
    },
    "/public/dashboard/app.js": {
      contentType: "application/javascript; charset=utf-8",
      file: "app.js",
      cache: "public, max-age=3600",
    },
    "/public/dashboard/chart.js": CHART_JS_ASSET,
  };
  for (const [path, { contentType, file, cache, dir }] of Object.entries(
    PUBLIC_STATIC_FILES,
  )) {
    app.get(path, async (c) => {
      try {
        const body = await Bun.file(join(dir ?? dashboardDir, file)).text();
        const headers: Record<string, string> = { "Content-Type": contentType };
        if (cache) headers["Cache-Control"] = cache;
        return new Response(body, { headers });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return c.json({ error: "Not found" }, 404);
        }
        console.error("Static file error [%s]:", file, err);
        return c.json({ error: "Internal server error" }, 500);
      }
    });
  }

  return app;
}
