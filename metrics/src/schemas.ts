/**
 * metrics/src/schemas.ts
 * Zod schemas for metrics API request params and response shapes.
 */

import { z } from "@hono/zod-openapi";

// ─── Request schemas ─────────────────────────────────────────────────────────

export const AccountIdQuerySchema = z.object({
  accountId: z.string().min(1).optional().openapi({
    description:
      "Restrict to one account the caller may read; 400 if unknown, 403 if outside the caller's accounts. Absent (or 'all') means every account the caller may read.",
    example: "clx1acc",
  }),
});

export const DateRangeQuerySchema = AccountIdQuerySchema.extend({
  preset: z.enum(["today", "7d", "30d", "90d"]).optional().openapi({
    description: "Preset date range",
    example: "7d",
  }),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
    .optional()
    .openapi({
      description: "Custom start date (YYYY-MM-DD)",
      example: "2026-04-01",
    }),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
    .optional()
    .openapi({
      description: "Custom end date (YYYY-MM-DD)",
      example: "2026-04-03",
    }),
});

export const TrendsQuerySchema = DateRangeQuerySchema.extend({
  groupBy: z.enum(["day", "week", "hour"]).optional().openapi({
    description: "Time-series grouping granularity",
    example: "day",
  }),
});

// ─── Response schemas ─────────────────────────────────────────────────────────

export const SummaryResultSchema = z
  .object({
    tasksCompleted: z.number().int(),
    tasksBlocked: z.number().int(),
    taskBlockedRate: z.number().nullable(),
    avgCycleTimeHours: z.number().nullable(),
    avgActualHours: z.number().nullable(),
    avgEstimatedHours: z.number().nullable(),
    avgRetries: z.number().nullable(),
    avgFilesChanged: z.number().nullable(),
    ciGatesTotal: z.number().int(),
    ciFirstPass: z.number().int(),
    ciFirstPassRate: z.number().nullable(),
    avgFixAttempts: z.number().nullable(),
    simplifyTotal: z.number().int(),
    simplifyTotalFixes: z.number(),
    simplifyAvgDry: z.number().nullable(),
    simplifyAvgDeadCode: z.number().nullable(),
    simplifyAvgNaming: z.number().nullable(),
    simplifyAvgComplexity: z.number().nullable(),
    simplifyAvgConsistency: z.number().nullable(),
    reviewsTotal: z.number().int(),
    reviewsShipIt: z.number().int(),
    reviewShipItRate: z.number().nullable(),
    avgReviewIterations: z.number().nullable(),
    shipwrightPrsMerged: z.number().int(),
    complexityDist: z.object({
      c1: z.number().int(),
      c2: z.number().int(),
      c3: z.number().int(),
      c4: z.number().int(),
      c5: z.number().int(),
    }),
    avgFixCascadeDepth: z.number().nullable(),
    coverageReports: z.number().int(),
    avgCoverageDelta: z.number().nullable(),
  })
  .openapi("SummaryResult");

const TrendsPeriodSchema = z.object({
  period: z.string(),
  tasksCompleted: z.number().int(),
  ciGates: z.number().int(),
  ciFirstPass: z.number().int(),
  ciFirstPassCount: z.number().int(),
  simplifyPasses: z.number().int(),
  simplifyFixes: z.number(),
  tasksBlocked: z.number().int(),
  reviews: z.number().int(),
  tasksStarted: z.number().int(),
  reviewsShipIt: z.number().int(),
  avgActualHours: z.number().nullable(),
  avgEstimatedHours: z.number().nullable(),
  avgRetries: z.number().nullable(),
  avgFilesChanged: z.number().nullable(),
  avgFixAttempts: z.number().nullable(),
  avgCycleTimeHours: z.number().nullable(),
  shipwrightPrsMerged: z.number().int(),
  simplifyAvgDry: z.number().nullable(),
  simplifyAvgDeadCode: z.number().nullable(),
  simplifyAvgNaming: z.number().nullable(),
  simplifyAvgComplexity: z.number().nullable(),
  simplifyAvgConsistency: z.number().nullable(),
  avgReviewFindings: z.number().nullable(),
  coverageReports: z.number().int(),
  avgCoverageDelta: z.number().nullable(),
});

export const TrendsResultSchema = z
  .object({
    rows: z.array(TrendsPeriodSchema),
  })
  .openapi("TrendsResult");

const FeatureMetricSchema = z
  .object({
    prefix: z.string().openapi({ example: "MQ" }),
    tasksCompleted: z.number().int().openapi({ example: 3 }),
    avgActualH: z.number().nullable().openapi({ example: 2.5 }),
    avgEstimatedH: z.number().nullable().openapi({ example: 3.0 }),
    ciFirstPassRate: z.number().nullable().openapi({ example: 75 }),
    reviewShipItRate: z.number().nullable().openapi({ example: 100 }),
  })
  .openapi("FeatureMetric");

export const FeaturesResultSchema = z
  .object({
    features: z.array(FeatureMetricSchema),
  })
  .openapi("FeaturesResult");

export const QueueResultSchema = z
  .object({
    tasksStarted: z.number().int().openapi({ example: 12 }),
    tasksMerged: z.number().int().openapi({ example: 9 }),
    tasksBlocked: z.number().int().openapi({ example: 1 }),
    tasksApproved: z.number().int().openapi({ example: 9 }),
    blockRate: z.number().nullable().openapi({ example: 8.33 }),
    avgCycleTimeDays: z.number().nullable().openapi({ example: 1.4 }),
    avgReviewFindings: z.number().nullable().openapi({ example: 2.1 }),
  })
  .openapi("QueueResult");

// ─── Merged-PRs-by-repo schemas (POM-2.1) ────────────────────────────────────

export const MergedPrsQuerySchema = DateRangeQuerySchema.extend({
  groupBy: z.enum(["day", "week"]).openapi({
    description: "Time bucket granularity — required, no default",
    example: "week",
  }),
});

const OriginBreakdownSchema = z
  .object({
    shipwright: z.number().int().openapi({ example: 4 }),
    ci: z.number().int().openapi({ example: 2 }),
    dependency_bot: z.number().int().openapi({ example: 3 }),
    human: z.number().int().openapi({ example: 1 }),
    unknown: z.number().int().openapi({ example: 0 }),
  })
  .openapi("OriginBreakdown");

// Commits-per-PR breakdown (CPP-1.3) — average commit count per qualifying
// PR (origin:"shipwright", non-null commitCount), split by pipeline phase.
// Distinct from the plugin's "CI first-pass rate" metric — see
// docs/metrics.md's response-shape section for the full explanation.
const CommitBreakdownSchema = z
  .object({
    docsRefresh: z.number().openapi({ example: 0.4 }),
    reviewPatch: z.number().openapi({ example: 1.2 }),
    ciFix: z.number().openapi({ example: 0.3 }),
    implementation: z.number().openapi({ example: 2.1 }),
  })
  .openapi("CommitBreakdown");

const MergedPrsRepoSchema = z
  .object({
    repo: z.string().openapi({ example: "org/repo" }),
    total: z.number().int().openapi({ example: 10 }),
    byOrigin: OriginBreakdownSchema,
    avgCommitCount: z.number().nullable().openapi({ example: 4 }),
    commitBreakdown: CommitBreakdownSchema.nullable(),
  })
  .openapi("MergedPrsRepo");

const MergedPrsTrendPointSchema = z
  .object({
    period: z.string().openapi({ example: "2026-06-01" }),
    repo: z.string().openapi({ example: "org/repo" }),
    byOrigin: OriginBreakdownSchema,
  })
  .openapi("MergedPrsTrendPoint");

export const MergedPrsResultSchema = z
  .object({
    from: z.string().openapi({ example: "2026-06-01T00:00:00.000Z" }),
    to: z.string().openapi({ example: "2026-06-07T23:59:59.999Z" }),
    groupBy: z.enum(["day", "week"]).openapi({ example: "week" }),
    repos: z.array(MergedPrsRepoSchema),
    trend: z.array(MergedPrsTrendPointSchema),
  })
  .openapi("MergedPrsResult");

// ─── Coverage schemas (CVT-3.1) ──────────────────────────────────────────────

const CoverageRepoSchema = z
  .object({
    repo: z.string().openapi({ example: "org/repo" }),
    linesPct: z.number().openapi({ example: 82.5 }),
    branchesPct: z.number().nullable().openapi({ example: 78 }),
    functionsPct: z.number().nullable().openapi({ example: 90 }),
    commitSha: z.string().openapi({ example: "9fceb02d0ae5" }),
    measuredAt: z.string().openapi({ example: "2026-06-07T12:00:00.000Z" }),
    deltaVsPrevious: z.number().nullable().openapi({
      example: 1.5,
      description:
        "linesPct minus the previous snapshot's linesPct; null when there is no previous snapshot.",
    }),
    stale: z.boolean().openapi({
      description: "True when measuredAt is more than 14 days old.",
    }),
  })
  .openapi("CoverageRepo");

const CoverageTrendPointSchema = z
  .object({
    repo: z.string().openapi({ example: "org/repo" }),
    measuredAt: z.string().openapi({ example: "2026-06-01T12:00:00.000Z" }),
    commitSha: z.string().openapi({ example: "9fceb02d0ae5" }),
    linesPct: z.number().openapi({ example: 81 }),
  })
  .openapi("CoverageTrendPoint");

export const CoverageResultSchema = z
  .object({
    repos: z.array(CoverageRepoSchema),
    trend: z.array(CoverageTrendPointSchema),
  })
  .openapi("CoverageResult");

// ─── Readiness schemas (RDY-5.1) ─────────────────────────────────────────────

const ReadinessFailingCheckSchema = z
  .object({
    id: z.string().openapi({ example: "ci-required" }),
    level: z.number().int().openapi({ example: 3 }),
    owner: z.string().openapi({
      example: "environments-scan",
      description: "System cron that owns the fix, or `operator`.",
    }),
    ownerRunning: z.boolean().openapi({
      description:
        "False when the owner cron is disabled, missing, or not scoped to the repo.",
    }),
    title: z.string().openapi({
      example: "CI required",
      description: "Catalogue title; the check id when not in the catalogue.",
    }),
    reason: z.string().nullable().openapi({
      example: "no required status checks",
      description: "Reason recorded on the snapshot check; null when none.",
    }),
  })
  .openapi("ReadinessFailingCheck");

const ReadinessRepoCronSchema = z
  .object({
    cron: z.string().openapi({ example: "entropy-patrol" }),
    level: z.number().int().openapi({ example: 2 }),
    levelChange: z.number().int().nullable().openapi({
      description:
        "Level now minus the level at the change window start; null when unknown.",
    }),
    cronOff: z.enum(["disabled", "out_of_scope"]).nullable().openapi({
      description:
        "`disabled` when the cron is disabled or missing; `out_of_scope` when enabled but not covering the repo; null when it runs.",
    }),
    failingAtNextLevel: z.boolean(),
    openTasks: z.number().int(),
    waitingTasks: z.number().int(),
    session: z.string().nullable().openapi({ example: "entropy-patrol-repo" }),
  })
  .openapi("ReadinessRepoCron");

const ReadinessRepoSchema = z
  .object({
    repo: z.string().openapi({ example: "org/repo" }),
    level: z.number().int().openapi({ example: 2 }),
    failingChecks: z.array(ReadinessFailingCheckSchema),
    scoredAt: z.string().openapi({ example: "2026-06-19T00:00:00.000Z" }),
    stale: z.boolean().openapi({
      description:
        "True when the latest snapshot is more than 7 days old or was recorded under catalogue version 1.",
    }),
    cronLevels: z
      .record(z.string(), z.number().int().min(0).max(5))
      .nullable()
      .openapi({
        example: { "docs-freshness": 4, "entropy-patrol": 3 },
        description: "Level per system cron id; null for a stale repo.",
      }),
    levelChange: z.number().int().nullable().openapi({
      description:
        "Current level minus the level at the change window start; null when unknown or stale.",
    }),
    anyOwnerRunning: z.boolean().openapi({
      description:
        "True when at least one owning system cron is enabled and covers the repo.",
    }),
    crons: z.array(ReadinessRepoCronSchema).openapi({
      description: "One entry per owning cron; empty when the repo is stale.",
    }),
  })
  .openapi("ReadinessRepo");

const ReadinessTrendPointSchema = z
  .object({
    weekStart: z.string().openapi({ example: "2026-06-13T12:00:00.000Z" }),
    weekEnd: z.string().openapi({ example: "2026-06-20T12:00:00.000Z" }),
    percentAtOrAboveFloor: z.number().nullable().openapi({ example: 50 }),
    repoCount: z.number().int().openapi({ example: 2 }),
  })
  .openapi("ReadinessTrendPoint");

export const READINESS_CHANGE_WINDOW_VALUES = ["1", "7", "30", "90"] as const;

export const ReadinessQuerySchema = AccountIdQuerySchema.extend({
  changeWindowDays: z.enum(READINESS_CHANGE_WINDOW_VALUES).optional().openapi({
    description:
      "Window (days) for every levelChange. One of 1, 7, 30 or 90; default 30. Any other value is a 400.",
    example: "30",
  }),
});

export const ReadinessResultSchema = z
  .object({
    changeWindowDays: z.number().int().openapi({
      example: 30,
      description: "The change window (days) used for every levelChange.",
    }),
    percentAtOrAboveFloor: z.number().nullable().openapi({
      example: 50,
      description:
        "Percent (0-100) of non-stale repos at Level 3+; null when there are none.",
    }),
    repoCount: z.number().int().openapi({ example: 2 }),
    staleCount: z.number().int().openapi({ example: 0 }),
    levelDistribution: z.record(z.string(), z.number().int()),
    repos: z.array(ReadinessRepoSchema),
    trend: z.array(ReadinessTrendPointSchema).openapi({
      description: "12 weekly points, oldest first.",
    }),
  })
  .openapi("ReadinessResult");

export const ReadinessCatalogueSchema = z
  .object({
    version: z.number().int().openapi({ example: 2 }),
    levels: z.array(
      z.object({ level: z.number().int(), question: z.string() }),
    ),
    checks: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        level: z.number().int(),
        owner: z.string(),
      }),
    ),
    systemCrons: z.array(
      z.object({ id: z.string(), summary: z.string(), docsAnchor: z.string() }),
    ),
    owners: z.array(
      z.object({
        id: z.string(),
        joinsAt: z.number().int(),
        levels: z.array(
          z.object({
            level: z.number().int(),
            description: z.string(),
            docsAnchor: z.string(),
            notYet: z.boolean(),
          }),
        ),
      }),
    ),
  })
  .openapi("ReadinessCatalogue");

// ─── PR outcomes schemas (PAU-1.8) ───────────────────────────────────────────

const PrOutcomesSeriesSchema = z
  .object({
    contextFingerprint: z.string().openapi({ example: "a1b2c3d4" }),
    windowFrom: z.string().openapi({ example: "2026-06-01T00:00:00.000Z" }),
    windowTo: z.string().openapi({ example: "2026-06-07T23:59:59.999Z" }),
    prs: z.number().int().openapi({ example: 12 }),
    merged: z.number().int().openapi({ example: 10 }),
    reviewState: z
      .object({
        approved: z.number().int(),
        posted: z.number().int(),
        other: z.number().int(),
      })
      .openapi({ description: "PR count per reviewState" }),
    avgReviewCycles: z.number().nullable().openapi({ example: 1.4 }),
    avgPatchCycles: z.number().nullable().openapi({ example: 0.6 }),
    medianTimeToMergeMs: z.number().nullable().openapi({ example: 3600000 }),
  })
  .openapi("PrOutcomesSeries");

export const PrOutcomesResultSchema = z
  .object({
    from: z.string().openapi({ example: "2026-06-01T00:00:00.000Z" }),
    to: z.string().openapi({ example: "2026-06-07T23:59:59.999Z" }),
    attribution: z.literal("window-correlation").openapi({
      description:
        "Each series aggregates every PR in the window between a context fingerprint's first and last seen — a time-window correlation, not per-PR attribution to that fingerprint.",
    }),
    series: z.array(PrOutcomesSeriesSchema),
  })
  .openapi("PrOutcomesResult");

// ─── System-cron work metrics (SCM-8.3) ───────────────────────────────────────

const FilteredCountSchema = z
  .object({
    count: z.number().int().openapi({ example: 12 }),
    filter: z.record(z.string(), z.string()).openapi({
      description:
        "Task-store GET /tasks params for this count's drill-down list. `bucket` is the metrics-side derivation rule (status + PR state) and `sourceNot` means source != that value; both are applied by the caller, not the task store.",
      example: {
        originKind: "cron",
        originRef: "test-readiness",
        createdFrom: "2026-11-11T08:00:00.000Z",
        createdTo: "2026-11-18T07:59:59.999Z",
        source: "system-cron",
        bucket: "shipped",
      },
    }),
  })
  .openapi("FilteredCount");

const SystemCronRowSchema = z
  .object({
    id: z.string().openapi({ example: "test-readiness" }),
    accountId: z.string().openapi({
      example: "default",
      description:
        "Account the cron belongs to. Crons are per account, so the same id in two accounts is two rows with separate counts.",
    }),
    name: z.string().openapi({ example: "Test readiness" }),
    enabled: z.boolean(),
    schedule: z.string().openapi({ example: "0 7 * * *" }),
    fires: FilteredCountSchema,
    tasksCreated: FilteredCountSchema,
    buckets: z.object({
      shipped: FilteredCountSchema,
      inFlight: FilteredCountSchema,
      stuck: FilteredCountSchema,
      failed: FilteredCountSchema,
      noOp: FilteredCountSchema,
      pending: FilteredCountSchema,
    }),
    followOn: z.object({
      created: FilteredCountSchema,
      shipped: FilteredCountSchema,
    }),
  })
  .openapi("SystemCronRow");

export const SystemCronsResultSchema = z
  .object({
    from: z.string().openapi({ example: "2026-11-11T08:00:00.000Z" }),
    to: z.string().openapi({ example: "2026-11-18T07:59:59.999Z" }),
    crons: z.array(SystemCronRowSchema),
    meta: z.object({
      generatedAt: z.string().openapi({ example: "2026-11-18T12:00:00.000Z" }),
      repoCount: z.number().int(),
      accountId: z.string().nullable(),
    }),
  })
  .openapi("SystemCronsResult");

// ─── Tokens schemas ───────────────────────────────────────────────────────────

const TokenTotalsSchema = z
  .object({
    input: z.number().openapi({ example: 1000 }),
    output: z.number().openapi({ example: 500 }),
    cacheRead: z.number().openapi({ example: 200 }),
    cacheCreation: z.number().openapi({ example: 100 }),
    total: z.number().openapi({ example: 1800 }),
    cost: z.number().openapi({ example: 0.5 }),
  })
  .openapi("TokenTotals");

const TokensBySessionTypeSchema = z
  .object({
    sessionType: z.string().openapi({ example: "slack_dm" }),
    input: z.number().openapi({ example: 400 }),
    output: z.number().openapi({ example: 200 }),
    cacheRead: z.number().openapi({ example: 80 }),
    cacheCreation: z.number().openapi({ example: 40 }),
    total: z.number().openapi({ example: 720 }),
    cost: z.number().openapi({ example: 0.2 }),
  })
  .openapi("TokensBySessionType");

const TokensByAgentSchema = z
  .object({
    agentId: z.string().openapi({ example: "agent-abc123" }),
    agentName: z.string().optional().openapi({ example: "Bodhi" }),
    input: z.number().openapi({ example: 1000 }),
    output: z.number().openapi({ example: 500 }),
    cacheRead: z.number().openapi({ example: 200 }),
    cacheCreation: z.number().openapi({ example: 100 }),
    total: z.number().openapi({ example: 1800 }),
    cost: z.number().openapi({ example: 0.5 }),
  })
  .openapi("TokensByAgent");

const TokenTrendSchema = z
  .object({
    date: z.string().openapi({ example: "2026-04-01" }),
    input: z.number().openapi({ example: 300 }),
    output: z.number().openapi({ example: 150 }),
    cacheRead: z.number().openapi({ example: 60 }),
    cacheCreation: z.number().openapi({ example: 30 }),
    total: z.number().openapi({ example: 540 }),
    cost: z.number().openapi({ example: 0.15 }),
  })
  .openapi("TokenTrend");

const TokensByAgentBySessionTypeSchema = z
  .object({
    agentId: z.string(),
    sessionType: z.string(),
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheCreation: z.number(),
    total: z.number(),
    cost: z.number(),
  })
  .openapi("TokensByAgentBySessionType");

const TokensByAgentByCronSchema = z
  .object({
    agentId: z.string(),
    cronName: z.string(),
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheCreation: z.number(),
    total: z.number(),
    cost: z.number(),
  })
  .openapi("TokensByAgentByCron");

const TokensByAgentByModelSchema = z
  .object({
    agentId: z.string(),
    model: z.string(),
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheCreation: z.number(),
    total: z.number(),
    cost: z.number(),
  })
  .openapi("TokensByAgentByModel");

const TokensByAgentByCronModelSchema = z
  .object({
    agentId: z.string(),
    cronName: z.string(),
    model: z.string(),
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheCreation: z.number(),
    total: z.number(),
    cost: z.number(),
  })
  .openapi("TokensByAgentByCronModel");

export const TokensResultSchema = z
  .object({
    totals: TokenTotalsSchema,
    bySessionType: z.array(TokensBySessionTypeSchema),
    byAgent: z.array(TokensByAgentSchema),
    trends: z.array(TokenTrendSchema),
    byAgentSessionType: z.array(TokensByAgentBySessionTypeSchema),
    byAgentCron: z.array(TokensByAgentByCronSchema),
    byAgentModel: z.array(TokensByAgentByModelSchema),
    byAgentCronModel: z.array(TokensByAgentByCronModelSchema),
  })
  .openapi("TokensResult");

// ─── Cost-efficiency schemas ──────────────────────────────────────────────────

const CostEfficiencyModelRowSchema = z
  .object({
    modelFamily: z.string().openapi({ example: "claude-sonnet-4-6" }),
    routedUsd: z.number().openapi({ example: 0.5 }),
    counterfactualOpusUsd: z.number().openapi({ example: 1.2 }),
    savingsUsd: z.number().openapi({ example: 0.7 }),
  })
  .openapi("CostEfficiencyModelRow");

const CostEfficiencyFleetSchema = z
  .object({
    routedUsd: z.number().openapi({ example: 1.5 }),
    counterfactualOpusUsd: z.number().openapi({ example: 2.3 }),
    savingsUsd: z.number().openapi({ example: 0.8 }),
    savingsPct: z.number().nullable().openapi({ example: 34.8 }),
    byModel: z.array(CostEfficiencyModelRowSchema),
  })
  .openapi("CostEfficiencyFleet");

const CostEfficiencyAgentModelRowSchema = z
  .object({
    agentId: z.string().openapi({ example: "agent-abc123" }),
    modelFamily: z.string().openapi({ example: "claude-sonnet-4-6" }),
    routedUsd: z.number().openapi({ example: 5.25 }),
    counterfactualOpusUsd: z.number().openapi({ example: 12.5 }),
    savingsUsd: z.number().openapi({ example: 7.25 }),
    savingsPct: z.number().nullable().openapi({ example: 58.0 }),
  })
  .openapi("CostEfficiencyAgentModelRow");

const CostEfficiencyCronRowSchema = z
  .object({
    cronKey: z.string().openapi({ example: "agent-a:morning-brief" }),
    modelFamily: z.string().openapi({ example: "claude-sonnet-4-6" }),
    routedUsd: z.number().openapi({ example: 0.3 }),
    counterfactualOpusUsd: z.number().openapi({ example: 0.7 }),
    savingsUsd: z.number().openapi({ example: 0.4 }),
  })
  .openapi("CostEfficiencyCronRow");

export const CostEfficiencyResultSchema = z
  .object({
    fleet: CostEfficiencyFleetSchema,
    byAgentModel: z.array(CostEfficiencyAgentModelRowSchema),
    byCronModel: z.array(CostEfficiencyCronRowSchema),
    runsWithCostData: z.number().int().openapi({ example: 10 }),
    runsTotal: z.number().int().openapi({ example: 12 }),
    note: z.string().openapi({
      example:
        "counterfactualOpusUsd is a hypothetical: what these runs would have cost if all models were claude-opus-4-8.",
    }),
  })
  .openapi("CostEfficiencyResult");

// ─── Response envelope schema ─────────────────────────────────────────────────

const MetaSchema = z
  .object({
    dateRange: z.object({
      from: z.string().openapi({ example: "2026-04-01T00:00:00.000Z" }),
      to: z.string().openapi({ example: "2026-04-07T23:59:59.999Z" }),
    }),
    generatedAt: z.string().openapi({ example: "2026-04-03T12:00:00.000Z" }),
    queryTimeMs: z.number().openapi({ example: 42 }),
    accountId: z.string().nullable().optional().openapi({
      description:
        "Account the request was scoped to; null for the caller's full set. Omitted on public routes.",
    }),
  })
  .openapi("ResponseMeta");

export type ResponseMeta = z.infer<typeof MetaSchema>;
