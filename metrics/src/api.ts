/**
 * metrics/src/api.ts
 * Metrics Hono sub-app factory.
 * Five endpoints: /metrics/summary, /metrics/trends, /metrics/features,
 * /metrics/queue, /metrics/tokens.
 */

import { dirname, join } from "node:path";
import {
  buildSentryInitOptions,
  type ErrorCapturingClient,
} from "@app-vitals/agent-lib/sentry";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { sentry } from "@sentry/hono/bun";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { verify } from "hono/jwt";
import { renderDashboardPage } from "./dashboard/dashboard-page.ts";
import {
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
  ACCOUNT_COOKIE,
  AccountSelectionError,
  type AllowedAccounts,
  resolveAccountSelectionWithCookie,
  resolveAllowedAccounts,
} from "./lib/allowed-accounts.ts";
import {
  type AppHandler,
  type AuthEnv,
  type Caller,
  constantTimeEqual,
} from "./lib/api-auth.ts";
import { ErrorSchema } from "./lib/api-schemas.ts";
import { registerWithAuthz } from "./lib/api-utils.ts";
import { ApiError, makeOnError } from "./lib/errors.ts";
import {
  createSessionMiddleware,
  SESSION_COOKIE,
} from "./lib/session-middleware.ts";
import type {
  MetricsProvider,
  QueryDateRange,
  TrendsGroupBy,
} from "./metrics-provider.ts";
import {
  CostEfficiencyResultSchema,
  CoverageResultSchema,
  DateRangeQuerySchema,
  FeaturesResultSchema,
  MergedPrsQuerySchema,
  MergedPrsResultSchema,
  PrOutcomesResultSchema,
  QueueResultSchema,
  ReadinessCatalogueSchema,
  ReadinessQuerySchema,
  ReadinessResultSchema,
  SummaryResultSchema,
  SystemCronsResultSchema,
  TokensResultSchema,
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
  /** Owner-gate: require OWNER role for session-cookie auth. Default false. */
  requireOwnerRole?: boolean;
  /** Optional single-token bearer gate (METRICS_DASHBOARD_TOKEN). Default off. */
  dashboardToken?: string;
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
}

// ─── Route definitions (inlined) ─────────────────────────────────────────────

const summaryRoute = createRoute({
  method: "get",
  path: "/metrics/summary",
  summary: "All pipeline metrics",
  description:
    "Returns all Shipwright pipeline metrics: task counts, CI gates, simplify fixes, coverage, reviews, Shipwright PRs merged.",
  request: { query: DateRangeQuerySchema },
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
    "Returns per-feature-prefix aggregates: task count, avg hours, CI first-pass rate, review SHIP IT rate. Features are grouped by task ID prefix (e.g., MQ, DR).",
  request: { query: DateRangeQuerySchema },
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

const queueRoute = createRoute({
  method: "get",
  path: "/metrics/queue",
  summary: "Queue throughput metrics",
  description:
    "Returns Shipwright v3 queue metrics: funnel counts, block rate, avg cycle time in days, and avg review findings.",
  request: { query: DateRangeQuerySchema },
  responses: {
    200: {
      description: "Queue metrics",
      content: { "application/json": { schema: QueueResultSchema } },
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

const tokensRoute = createRoute({
  method: "get",
  path: "/metrics/tokens",
  summary: "Agent token usage metrics",
  description:
    "Returns agent_token_usage token totals, per session_type breakdown, per agent_id breakdown, and daily trends.",
  request: { query: DateRangeQuerySchema },
  responses: {
    200: {
      description: "Token usage metrics",
      content: { "application/json": { schema: TokensResultSchema } },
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

const costEfficiencyRoute = createRoute({
  method: "get",
  path: "/metrics/cost-efficiency",
  summary: "Cost efficiency metrics",
  description:
    "Returns fleet-wide and per-cron×model cost efficiency: routed cost vs all-Opus counterfactual. Run/cron-centric — no task dependency.",
  request: { query: DateRangeQuerySchema },
  responses: {
    200: {
      description: "Cost efficiency metrics",
      content: { "application/json": { schema: CostEfficiencyResultSchema } },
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
  request: { query: DateRangeQuerySchema },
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
  request: { query: DateRangeQuerySchema },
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

function toNullableString(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return String(v);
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
// The summary/trends/features/queue handlers depend only on a MetricsProvider,
// so they are extracted into factories that close over the provider. Both the
// authenticated app (createMetricsApp) and the public app
// (createPublicMetricsApp) register the same handler logic against their own
// route definitions — no duplicated aggregation code.

function makeCostEfficiencyHandler(
  provider: MetricsProvider,
): AppHandler<typeof costEfficiencyRoute> {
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
    const startMs = Date.now();

    try {
      const result = await scoped(provider, c).query({
        kind: "costEfficiency",
        range: dateRange,
      });

      const scopeIdx = result.columns.indexOf("scope");
      const modelIdx = result.columns.indexOf("model_family");
      const routedIdx = result.columns.indexOf("routed_usd");
      const opusIdx = result.columns.indexOf("opus_usd");
      const savingsIdx = result.columns.indexOf("savings_usd");

      const fleetByModel: Array<{
        modelFamily: string;
        routedUsd: number;
        counterfactualOpusUsd: number;
        savingsUsd: number;
      }> = [];

      const byAgentModel: Array<{
        agentId: string;
        modelFamily: string;
        routedUsd: number;
        counterfactualOpusUsd: number;
        savingsUsd: number;
        savingsPct: number | null;
      }> = [];

      const byCronModel: Array<{
        cronKey: string;
        modelFamily: string;
        routedUsd: number;
        counterfactualOpusUsd: number;
        savingsUsd: number;
      }> = [];

      let fleetRoutedUsd = 0;
      let fleetOpusUsd = 0;

      for (const row of result.results) {
        const scope = row[scopeIdx] as string;
        const modelFamily = row[modelIdx] as string;
        const routedUsd = toNum(row[routedIdx]);
        const opusUsd = toNum(row[opusIdx]);
        const savingsUsd = toNum(row[savingsIdx]);

        if (scope === "fleet") {
          fleetByModel.push({
            modelFamily,
            routedUsd,
            counterfactualOpusUsd: opusUsd,
            savingsUsd,
          });
          fleetRoutedUsd += routedUsd;
          fleetOpusUsd += opusUsd;
        } else if (scope.startsWith("agent:")) {
          const agentId = scope.slice("agent:".length);
          const savingsPct =
            opusUsd > 0
              ? Math.round((savingsUsd / opusUsd) * 10000) / 100
              : null;
          byAgentModel.push({
            agentId,
            modelFamily,
            routedUsd,
            counterfactualOpusUsd: opusUsd,
            savingsUsd,
            savingsPct,
          });
        } else if (scope.startsWith("cron:")) {
          const cronKey = scope.slice("cron:".length);
          byCronModel.push({
            cronKey,
            modelFamily,
            routedUsd,
            counterfactualOpusUsd: opusUsd,
            savingsUsd,
          });
        }
      }

      const fleetSavingsUsd = fleetOpusUsd - fleetRoutedUsd;
      const fleetSavingsPct =
        fleetOpusUsd > 0
          ? Math.round((fleetSavingsUsd / fleetOpusUsd) * 10000) / 100
          : null;

      const runsTotal = new Set(byCronModel.map((r) => r.cronKey)).size;
      const runsWithCostData = new Set(
        byCronModel.filter((r) => r.routedUsd > 0).map((r) => r.cronKey),
      ).size;

      return c.json(
        wrapResponse(
          {
            fleet: {
              routedUsd: fleetRoutedUsd,
              counterfactualOpusUsd: fleetOpusUsd,
              savingsUsd: fleetSavingsUsd,
              savingsPct: fleetSavingsPct,
              byModel: fleetByModel,
            },
            byAgentModel,
            byCronModel,
            runsWithCostData,
            runsTotal,
            note: "counterfactualOpusUsd is a hypothetical: what these runs would have cost if all models were claude-opus-4-8.",
          },
          {
            dateRange: dateRangeMeta,
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
          },
        ),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

function makeSummaryHandler(
  provider: MetricsProvider,
): AppHandler<typeof summaryRoute> {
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
    const startMs = Date.now();

    try {
      const [result, cycleTimeResult] = await Promise.all([
        scoped(provider, c).query({ kind: "summary", range: dateRange }),
        scoped(provider, c).query({
          kind: "summaryCycleTime",
          range: dateRange,
        }),
      ]);
      const row = rowToObject(result) ?? {};
      const cycleTimeRow = rowToObject(cycleTimeResult) ?? {};

      const ciTotal = toNum(row.ci_gates_total);
      const ciFirst = toNum(row.ci_first_pass);
      const reviewsTotal = toNum(row.reviews_total);
      const reviewsShipIt = toNum(row.reviews_ship_it);
      const avgActual = toNumOrNull(row.avg_actual_hours);
      const avgEstimated = toNumOrNull(row.avg_estimated_hours);
      const tasksCompleted = toNum(row.tasks_completed);
      const tasksBlocked = toNum(row.tasks_blocked);

      const ciFirstPassRate =
        ciTotal > 0 ? Math.round((ciFirst / ciTotal) * 10000) / 100 : null;
      const reviewShipItRate =
        reviewsTotal > 0
          ? Math.round((reviewsShipIt / reviewsTotal) * 10000) / 100
          : null;
      const taskBlockedRate =
        tasksCompleted + tasksBlocked > 0
          ? Math.round(
              (tasksBlocked / (tasksCompleted + tasksBlocked)) * 10000,
            ) / 100
          : null;

      const avgFixCascadeDepthRaw = toNumOrNull(row.avg_fix_cascade_depth);
      const avgFixCascadeDepth =
        avgFixCascadeDepthRaw === 0 ? null : avgFixCascadeDepthRaw;

      const avgCycleTimeRaw = toNumOrNull(cycleTimeRow.avg_cycle_time_hours);
      const avgCycleTimeHours = avgCycleTimeRaw === 0 ? null : avgCycleTimeRaw;

      return c.json(
        wrapResponse(
          {
            tasksCompleted,
            tasksBlocked,
            taskBlockedRate,
            avgCycleTimeHours,
            avgActualHours: avgActual,
            avgEstimatedHours: avgEstimated,
            avgRetries: toNumOrNull(row.avg_retries),
            avgFilesChanged: toNumOrNull(row.avg_files_changed),
            ciGatesTotal: ciTotal,
            ciFirstPass: ciFirst,
            ciFirstPassRate,
            avgFixAttempts: toNumOrNull(row.avg_fix_attempts),
            simplifyTotal: toNum(row.simplify_total),
            simplifyTotalFixes: toNum(row.simplify_total_fixes),
            simplifyAvgDry: toNumOrNull(row.simplify_avg_dry),
            simplifyAvgDeadCode: toNumOrNull(row.simplify_avg_dead_code),
            simplifyAvgNaming: toNumOrNull(row.simplify_avg_naming),
            simplifyAvgComplexity: toNumOrNull(row.simplify_avg_complexity),
            simplifyAvgConsistency: toNumOrNull(row.simplify_avg_consistency),
            reviewsTotal,
            reviewsShipIt,
            reviewShipItRate,
            avgReviewIterations: toNumOrNull(row.avg_review_iterations),
            shipwrightPrsMerged: toNum(row.shipwright_prs_merged),
            complexityDist: {
              c1: toNum(row.complexity_1),
              c2: toNum(row.complexity_2),
              c3: toNum(row.complexity_3),
              c4: toNum(row.complexity_4),
              c5: toNum(row.complexity_5),
            },
            avgFixCascadeDepth,
            coverageReports: toNum(row.coverage_reports),
            avgCoverageDelta: toNumOrNull(row.avg_coverage_delta),
          },
          {
            dateRange: dateRangeMeta,
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
          },
        ),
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
    const startMs = Date.now();

    try {
      const result = await scoped(provider, c).query({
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
          reviews: toNum(row.reviews),
          tasksStarted: toNum(row.tasks_started),
          reviewsShipIt: toNum(row.reviews_ship_it),
          avgActualHours: toNumOrNull(row.avg_actual_hours),
          avgEstimatedHours: toNumOrNull(row.avg_estimated_hours),
          avgRetries: toNumOrNull(row.avg_retries),
          avgFilesChanged: toNumOrNull(row.avg_files_changed),
          avgFixAttempts: toNumOrNull(row.avg_fix_attempts),
          avgCycleTimeHours: toNumOrNull(row.avg_cycle_time_hours),
          shipwrightPrsMerged: toNum(row.shipwright_prs_merged),
          simplifyAvgDry: toNumOrNull(row.simplify_avg_dry),
          simplifyAvgDeadCode: toNumOrNull(row.simplify_avg_dead_code),
          simplifyAvgNaming: toNumOrNull(row.simplify_avg_naming),
          simplifyAvgComplexity: toNumOrNull(row.simplify_avg_complexity),
          simplifyAvgConsistency: toNumOrNull(row.simplify_avg_consistency),
          avgReviewFindings: toNumOrNull(row.avg_review_findings),
          coverageReports: toNum(row.coverage_reports),
          avgCoverageDelta: toNumOrNull(row.avg_coverage_delta),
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
    const startMs = Date.now();

    try {
      const [tasksResult, ciResult, reviewsResult] = await Promise.all([
        scoped(provider, c).query({ kind: "featuresTasks", range: dateRange }),
        scoped(provider, c).query({ kind: "featuresCi", range: dateRange }),
        scoped(provider, c).query({
          kind: "featuresReviews",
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

      const reviewsByPrefix = new Map<
        string,
        { total: number; shipIt: number }
      >();
      for (const raw of reviewsResult.results) {
        const row = Object.fromEntries(
          reviewsResult.columns.map((col, i) => [col, (raw as unknown[])[i]]),
        );
        const prefix = String(row.feature_prefix ?? "");
        if (prefix) {
          reviewsByPrefix.set(prefix, {
            total: toNum(row.reviews_total),
            shipIt: toNum(row.reviews_ship_it),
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

        const reviews = reviewsByPrefix.get(prefix);
        const reviewShipItRate =
          reviews && reviews.total > 0
            ? Math.round((reviews.shipIt / reviews.total) * 10000) / 100
            : null;

        return {
          prefix,
          tasksCompleted: toNum(row.tasks_completed),
          avgActualH,
          avgEstimatedH,
          ciFirstPassRate,
          reviewShipItRate,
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
          },
        ),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };
}

function makeQueueHandler(
  provider: MetricsProvider,
): AppHandler<typeof queueRoute> {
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
    const startMs = Date.now();

    try {
      const [funnelResult, cycleStartedResult, cycleMergedResult] =
        await Promise.all([
          scoped(provider, c).query({ kind: "queueFunnel", range: dateRange }),
          scoped(provider, c).query({
            kind: "queueCycleStarted",
            range: dateRange,
          }),
          scoped(provider, c).query({
            kind: "queueCycleMerged",
            range: dateRange,
          }),
        ]);

      const funnelRow = rowToObject(funnelResult) ?? {};

      const tasksStarted = toNum(funnelRow.tasks_started);
      const tasksApproved = toNum(funnelRow.tasks_approved);
      const tasksMerged = toNum(funnelRow.tasks_merged);
      const tasksBlocked = toNum(funnelRow.tasks_blocked);

      const blockRate =
        tasksStarted > 0
          ? Math.round((tasksBlocked / tasksStarted) * 10000) / 100
          : null;

      const avgReviewFindingsRaw = toNumOrNull(funnelRow.avg_review_findings);
      const avgReviewFindings =
        avgReviewFindingsRaw === 0 ? null : avgReviewFindingsRaw;

      const startedMap = new Map<string, number>();
      for (const raw of cycleStartedResult.results) {
        const row = Object.fromEntries(
          cycleStartedResult.columns.map((col, i) => [
            col,
            (raw as unknown[])[i],
          ]),
        );
        const taskId = String(row.task_id ?? "");
        if (taskId) {
          startedMap.set(taskId, new Date(String(row.timestamp)).getTime());
        }
      }

      let totalDays = 0;
      let matchCount = 0;
      for (const raw of cycleMergedResult.results) {
        const row = Object.fromEntries(
          cycleMergedResult.columns.map((col, i) => [
            col,
            (raw as unknown[])[i],
          ]),
        );
        const taskId = String(row.task_id ?? "");
        const startedMs = startedMap.get(taskId);
        if (startedMs !== undefined) {
          const mergedMs = new Date(String(row.timestamp)).getTime();
          const diffDays = (mergedMs - startedMs) / (1000 * 60 * 60 * 24);
          totalDays += diffDays;
          matchCount++;
        }
      }

      const avgCycleTimeDays = matchCount > 0 ? totalDays / matchCount : null;

      return c.json(
        wrapResponse(
          {
            tasksStarted,
            tasksMerged,
            tasksBlocked,
            tasksApproved,
            blockRate,
            avgCycleTimeDays,
            avgReviewFindings,
          },
          {
            dateRange: dateRangeMeta,
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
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

    try {
      const result = await scoped(provider, c).query({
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
    const { preset, from, to } = c.req.valid("query");

    if ((from && !to) || (!from && to)) {
      return c.json({ error: "custom range requires both from and to" }, 400);
    }
    if (from && to) {
      const rangeError = validateCustomRange(from, to);
      if (rangeError) return c.json({ error: rangeError }, 400);
    }
    const crons = scoped(provider, c).systemCrons;
    if (!crons) {
      return c.json({ error: "system-cron metrics not supported" }, 501);
    }

    try {
      const result = await crons(resolveDateRange(preset, from, to));
      return c.json(result, 200);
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
    const readinessCatalogue = scoped(provider, c).readinessCatalogue;
    if (!readinessCatalogue) {
      return c.json({ error: "readiness catalogue not supported" }, 501);
    }
    const startMs = Date.now();
    try {
      const result = await readinessCatalogue();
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
    const readiness = scoped(provider, c).readiness;
    if (!readiness) {
      return c.json({ error: "readiness not supported" }, 501);
    }
    const { changeWindowDays } = c.req.valid("query");
    const startMs = Date.now();
    try {
      const result = await readiness(
        undefined,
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

function makeMergedPrsHandler(
  provider: MetricsProvider,
): AppHandler<typeof mergedPrsRoute> {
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
    const startMs = Date.now();

    try {
      const result = await scoped(provider, c).query({
        kind: "mergedPrsByRepo",
        range: dateRange,
        groupBy,
      });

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

      return c.json(
        wrapResponse(
          {
            from: dateRangeMeta.from,
            to: dateRangeMeta.to,
            groupBy,
            repos,
            trend,
          },
          {
            dateRange: dateRangeMeta,
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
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
    const startMs = Date.now();
    try {
      const result = await scoped(provider, c).query({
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
 * The provider with this request's account selection applied to every read:
 * a single account is sent through to the task store and platform, all
 * accounts (null) send none, and routes without the /metrics/* account
 * middleware (the public surface) leave the provider's scope untouched.
 */
function scoped(
  provider: MetricsProvider,
  c: { get: (key: "accountId") => string | null | undefined },
): MetricsProvider {
  const account = c.get("accountId");
  if (account === undefined) return provider;
  const { systemCrons, readiness, readinessCatalogue } = provider;
  return {
    query: (q) => provider.query({ ...q, account }),
    systemCrons:
      systemCrons && ((range) => systemCrons.call(provider, range, account)),
    readiness:
      readiness &&
      ((_account, changeWindowDays) =>
        readiness.call(provider, account, changeWindowDays)),
    readinessCatalogue:
      readinessCatalogue && (() => readinessCatalogue.call(provider)),
  };
}

/** `{ accountId }` for a single selected account; empty for all accounts. */
function accountScope(c: {
  get: (key: "accountId") => string | null | undefined;
}): { accountId?: string } {
  const accountId = c.get("accountId");
  return accountId ? { accountId } : {};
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
  const requireOwnerRole = deps?.requireOwnerRole ?? false;
  if (requireOwnerRole) {
    console.warn(
      "[metrics] METRICS_REQUIRE_OWNER_ROLE is enabled — the viewer role is resolved through POST /principals/lookup on your accountsClient URL (platform admin).",
    );
  }
  const dashboardToken = deps?.dashboardToken;
  const offlineMode = deps?.offlineMode ?? false;
  const dashboardDevAuth = deps?.dashboardDevAuth ?? false;
  const basePath = deps?.basePath ?? process.env.METRICS_BASE_PATH ?? "";
  const adminBaseUrl =
    deps?.adminBaseUrl ?? process.env.METRICS_ADMIN_APP_URL ?? "";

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
          accountsClient,
          requireOwnerRole,
          dashboardToken,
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

  // Metrics combined-auth middleware accepts either an admin bearer token
  // (scope === "*", scoped tokens already 403'd above) or an OWNER session
  // cookie. The kind="custom" policy documents that this dual gate is
  // applied at middleware-time, not in the route handler.
  const metricsPolicy = {
    kind: "custom" as const,
    check: () => {},
    justification:
      "Mixed auth: admin bearer token OR OWNER session cookie (enforced by createCombinedAuthMiddleware on /metrics/*)",
  };

  // ─── /metrics/summary, /trends, /features, /queue ─────────────────────────
  // Provider-bound handlers (shared with the public app via the make* factories).

  const handleSummary = makeSummaryHandler(provider);
  const handleTrends = makeTrendsHandler(provider);
  const handleFeatures = makeFeaturesHandler(provider);
  const handleQueue = makeQueueHandler(provider);

  // ─── /metrics/tokens ──────────────────────────────────────────────────────

  const handleTokens: AppHandler<typeof tokensRoute> = async (c) => {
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
    const startMs = Date.now();

    try {
      const [
        totalsResult,
        bySessionTypeResult,
        byAgentResult,
        trendsResult,
        byAgentBySessionTypeResult,
        byAgentByCronResult,
        byAgentByModelResult,
        byAgentByCronModelResult,
      ] = await Promise.all([
        scoped(provider, c).query({ kind: "tokensTotals", range: dateRange }),
        scoped(provider, c).query({
          kind: "tokensBySessionType",
          range: dateRange,
        }),
        scoped(provider, c).query({ kind: "tokensByAgent", range: dateRange }),
        scoped(provider, c).query({ kind: "tokensTrends", range: dateRange }),
        scoped(provider, c).query({
          kind: "tokensByAgentBySessionType",
          range: dateRange,
        }),
        scoped(provider, c).query({
          kind: "tokensByAgentByCron",
          range: dateRange,
        }),
        scoped(provider, c).query({
          kind: "tokensByAgentByModel",
          range: dateRange,
        }),
        scoped(provider, c).query({
          kind: "tokensByAgentByCronModel",
          range: dateRange,
        }),
      ]);

      const totalsRow = rowToObject(totalsResult) ?? {};
      const totals = {
        input: toNum(totalsRow.input_tokens),
        output: toNum(totalsRow.output_tokens),
        cacheRead: toNum(totalsRow.cache_read_input_tokens),
        cacheCreation: toNum(totalsRow.cache_creation_input_tokens),
        total: toNum(totalsRow.total_tokens),
        cost: toNum(totalsRow.cost_usd),
      };

      const bySessionType = resultToRows(bySessionTypeResult).map((row) => ({
        sessionType: String(row.session_type ?? ""),
        input: toNum(row.input_tokens),
        output: toNum(row.output_tokens),
        cacheRead: toNum(row.cache_read_input_tokens),
        cacheCreation: toNum(row.cache_creation_input_tokens),
        total: toNum(row.total_tokens),
        cost: toNum(row.cost_usd),
      }));

      const byAgentRaw = resultToRows(byAgentResult).map((row) => ({
        agentId: String(row.agent_id ?? ""),
        input: toNum(row.input_tokens),
        output: toNum(row.output_tokens),
        cacheRead: toNum(row.cache_read_input_tokens),
        cacheCreation: toNum(row.cache_creation_input_tokens),
        total: toNum(row.total_tokens),
        cost: toNum(row.cost_usd),
      }));

      const agentNameMap = new Map<string, string>();
      if (byAgentRaw.length > 0) {
        try {
          const scope = accountScope(c);
          const agents = await accountsClient.listAgents(scope);
          for (const agent of agents) {
            // Defensive: with one account selected, drop agents the platform
            // reports as belonging to a different account.
            if (
              scope.accountId &&
              agent.accountId &&
              agent.accountId !== scope.accountId
            ) {
              continue;
            }
            agentNameMap.set(agent.id, agent.name);
          }
        } catch (e) {
          process.stderr.write(
            `[metrics-api] listAgents failed — agentName resolution skipped: ${String(e)}\n`,
          );
        }
      }

      const byAgent = byAgentRaw.map((row) => ({
        ...row,
        agentName: agentNameMap.get(row.agentId),
      }));

      const trends = resultToRows(trendsResult).map((row) => ({
        date: String(row.period ?? ""),
        input: toNum(row.input_tokens),
        output: toNum(row.output_tokens),
        cacheRead: toNum(row.cache_read_input_tokens),
        cacheCreation: toNum(row.cache_creation_input_tokens),
        total: toNum(row.total_tokens),
        cost: toNum(row.cost_usd),
      }));

      const byAgentSessionType = resultToRows(byAgentBySessionTypeResult).map(
        (row) => ({
          agentId: String(row.agent_id ?? ""),
          sessionType: String(row.session_type ?? ""),
          input: toNum(row.input_tokens),
          output: toNum(row.output_tokens),
          cacheRead: toNum(row.cache_read_input_tokens),
          cacheCreation: toNum(row.cache_creation_input_tokens),
          total: toNum(row.total_tokens),
          cost: toNum(row.cost_usd),
        }),
      );

      const byAgentCronRaw = resultToRows(byAgentByCronResult).map((row) => ({
        agentId: String(row.agent_id ?? ""),
        cronName: String(row.cron_name ?? ""),
        // Pipeline phase this row's runs served (dev-task/review/patch/
        // deploy). null for legacy runs — falls back to today's
        // cronId-only grouping/display (WL-3.5 AC#1).
        phase: toNullableString(row.phase),
        input: toNum(row.input_tokens),
        output: toNum(row.output_tokens),
        cacheRead: toNum(row.cache_read_input_tokens),
        cacheCreation: toNum(row.cache_creation_input_tokens),
        total: toNum(row.total_tokens),
        cost: toNum(row.cost_usd),
      }));

      const cronDisplayNameMap = new Map<string, string>();
      if (byAgentCronRaw.length > 0) {
        const uniqueAgentIds = [
          ...new Set(byAgentCronRaw.map((r) => r.agentId)),
        ];
        await Promise.all(
          uniqueAgentIds.map(async (agentId) => {
            try {
              const jobs = await accountsClient.listAgentCronJobs(
                agentId,
                accountScope(c),
              );
              for (const job of jobs) {
                const displayName =
                  job.name ??
                  (job.prompt.length > 40
                    ? `${job.prompt.slice(0, 40).trim()}…`
                    : job.prompt);
                cronDisplayNameMap.set(job.id, displayName);
              }
            } catch (e) {
              process.stderr.write(
                `[metrics-api] listAgentCronJobs(${agentId}) failed — cronName resolution skipped: ${String(e)}\n`,
              );
            }
          }),
        );
      }

      const byAgentCron = byAgentCronRaw.map((row) => ({
        ...row,
        cronName: cronDisplayNameMap.get(row.cronName) ?? row.cronName,
      }));

      const byAgentCronModelRaw = resultToRows(byAgentByCronModelResult).map(
        (row) => ({
          agentId: String(row.agent_id ?? ""),
          cronName: String(row.cron_name ?? ""),
          model: String(row.model ?? ""),
          // See byAgentCronRaw above — null for legacy (no-phase) runs.
          phase: toNullableString(row.phase),
          input: toNum(row.input_tokens),
          output: toNum(row.output_tokens),
          cacheRead: toNum(row.cache_read_input_tokens),
          cacheCreation: toNum(row.cache_creation_input_tokens),
          total: toNum(row.total_tokens),
          cost: toNum(row.cost_usd),
        }),
      );

      const byAgentCronModel = byAgentCronModelRaw.map((row) => ({
        ...row,
        cronName: cronDisplayNameMap.get(row.cronName) ?? row.cronName,
      }));

      const byAgentModel = resultToRows(byAgentByModelResult).map((row) => ({
        agentId: String(row.agent_id ?? ""),
        model: String(row.model ?? ""),
        input: toNum(row.input_tokens),
        output: toNum(row.output_tokens),
        cacheRead: toNum(row.cache_read_input_tokens),
        cacheCreation: toNum(row.cache_creation_input_tokens),
        total: toNum(row.total_tokens),
        cost: toNum(row.cost_usd),
      }));

      return c.json(
        wrapResponse(
          {
            totals,
            bySessionType,
            byAgent,
            trends,
            byAgentSessionType,
            byAgentCron,
            byAgentModel,
            byAgentCronModel,
          },
          {
            dateRange: dateRangeMeta,
            generatedAt: new Date().toISOString(),
            queryTimeMs: Date.now() - startMs,
            ...accountMeta(c),
          },
        ),
        200,
      );
    } catch (err) {
      return handleQueryError(c, err);
    }
  };

  registerWithAuthz(app, summaryRoute, metricsPolicy, handleSummary);
  registerWithAuthz(app, trendsRoute, metricsPolicy, handleTrends);
  registerWithAuthz(app, featuresRoute, metricsPolicy, handleFeatures);
  registerWithAuthz(app, queueRoute, metricsPolicy, handleQueue);
  registerWithAuthz(app, tokensRoute, metricsPolicy, handleTokens);
  registerWithAuthz(
    app,
    costEfficiencyRoute,
    metricsPolicy,
    makeCostEfficiencyHandler(provider),
  );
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
    app.use("/dashboard", createSessionMiddleware(sessionSecret));
    app.use("/dashboard/*", createSessionMiddleware(sessionSecret));
  }

  app.get("/dashboard", async (c) => {
    if (offlineMode || dashboardDevAuth) {
      const body = renderDashboardPage({
        userName: offlineMode ? "Offline User" : "Dev User",
        isOwner: true,
        audience: "member",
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
    let isAdminViewer = jwtIsAdmin;
    let principal: PrincipalRecord | undefined;
    if (accountsClient && userId && (requireOwnerRole || !isAdminViewer)) {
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
    if (principal?.role === "owner") isAdminViewer = true;

    if (requireOwnerRole && accountsClient && userId && principal) {
      if (principal.role !== "owner") {
        const body = renderDashboardPage({
          userName,
          isOwner: false,
          audience: "member",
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
        console.error(`Static file error [${file}]:`, err);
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
 * admin_session cookie (browser dashboard). Returns 401 JSON on failure
 * so API clients get a machine-readable error rather than a redirect.
 */
function createCombinedAuthMiddleware(
  apiKeys: Map<string, Caller>,
  sessionSecret: string,
  accountsClient?: AccountsClient,
  requireOwnerRole = false,
  dashboardToken?: string,
) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const header = c.req.header("Authorization")?.trim();
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (token) {
      if (dashboardToken && constantTimeEqual(token, dashboardToken)) {
        c.set("caller", { name: "dashboard-token", scope: "*" });
        return next();
      }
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
            if (requireOwnerRole && accountsClient) {
              const principal = await accountsClient.lookupPrincipal(userId);
              if (principal?.role !== "owner") {
                return c.json({ error: "Forbidden" }, 401);
              }
            }
            c.set("caller", { name: email, scope: "*" });
            c.set("sessionUser", { userId, isAdmin: payload.isAdmin === true });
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
//   - omits token-usage entirely: GET /public/metrics/tokens → 404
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
const publicQueueRoute = createRoute({
  ...queueRoute,
  path: "/public/metrics/queue",
});
const publicCostEfficiencyRoute = createRoute({
  ...costEfficiencyRoute,
  path: "/public/metrics/cost-efficiency",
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
    publicQueueRoute,
    PUBLIC_POLICY,
    makeQueueHandler(provider) as unknown as AppHandler<
      typeof publicQueueRoute
    >,
  );

  registerWithAuthz(
    app,
    publicCostEfficiencyRoute,
    PUBLIC_POLICY,
    makeCostEfficiencyHandler(provider) as unknown as AppHandler<
      typeof publicCostEfficiencyRoute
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

  // Token usage is owner-only telemetry — not exposed publicly.
  app.get("/public/metrics/tokens", (c) => c.json({ error: "Not found" }, 404));

  // Read-only dashboard variant — pipeline panels only, no token usage.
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
        console.error(`Static file error [${file}]:`, err);
        return c.json({ error: "Internal server error" }, 500);
      }
    });
  }

  return app;
}
