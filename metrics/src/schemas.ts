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

/** `org/repo`, as the `repo` filter names a repository. */
const REPO_PATTERN = /^[^\s/]+\/[^\s/]+$/;

/** Most repos one request's `repo` filter may name; more is a 400. */
export const MAX_REPO_FILTER = 20;

/**
 * The repeatable `repo` filter (`?repo=a/x&repo=b/y`). A single occurrence
 * parses to a string, several to an array; use `repoFilterOf` to normalise.
 */
export const RepoFilterQuerySchema = z.object({
  repo: z
    .union([
      z.string().regex(REPO_PATTERN, "Must be org/repo"),
      z
        .array(z.string().regex(REPO_PATTERN, "Must be org/repo"))
        .min(1)
        .max(MAX_REPO_FILTER),
    ])
    .optional()
    .openapi({
      description:
        "Restrict to these repos (org/repo). Repeat to name several (at most 20): ?repo=a/x&repo=b/y. Absent means every repo. The applied filter is echoed in meta.filters.repo.",
      example: "app-vitals/shipwright",
    }),
});

/** The date range plus the repeatable repo filter, for routes whose records carry a repo. */
export const RepoDateRangeQuerySchema = DateRangeQuerySchema.extend(
  RepoFilterQuerySchema.shape,
);

/** The repo filter as a de-duplicated list; undefined when none was given. */
export function repoFilterOf(
  repo: string | string[] | undefined,
): string[] | undefined {
  if (repo === undefined) return undefined;
  return [...new Set(Array.isArray(repo) ? repo : [repo])];
}

/** `meta.filters` for a request that carried a repo filter. */
export const AppliedFiltersSchema = z
  .object({
    repo: z.array(z.string()).optional(),
    command: z.string().optional(),
    agent: z.string().optional(),
  })
  .optional()
  .openapi({
    description:
      "Filters applied to this response; present only when the request carried a filter.",
  });

/** `compare=previous`: add the equal-length period immediately before, with the change per figure. */
export const CompareQuerySchema = z.object({
  compare: z.enum(["previous"]).optional().openapi({
    description:
      "previous: also return the same figures for the equal-length period immediately before the range, and the absolute and relative change per figure (relative is omitted when the earlier figure is zero). meta.compare states both periods. Only routes that return a rate or a count accept it; others answer 400.",
    example: "previous",
  }),
});

/** The date range, repo filter and `compare`, for routes that return a rate or count. */
export const ComparableQuerySchema = RepoDateRangeQuerySchema.extend(
  CompareQuerySchema.shape,
);

/** Perfect-PR: comparable, plus a day or week trend (week is Monday-anchored). */
export const PerfectPrQuerySchema = ComparableQuerySchema.extend({
  groupBy: z.enum(["day", "week", "repo", "account"]).optional().openapi({
    description:
      "Trend bucket: week (default, Monday-anchored LA week) or day. trend.weeks[].week is the first day of the bucket. repo or account keeps the weekly trend and adds `groups`: one headline and parts per repo or account, computed in the same read.",
    example: "week",
  }),
  includeMissed: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true")
    .openapi({
      type: "string",
      enum: ["true", "false"],
      description:
        "true adds `missedPrs` (the period's missed PRs, newest first, up to `limit`) and `missedTotal` (the full count). Current period only.",
      example: "true",
    }),
  limit: z.coerce.number().int().min(1).max(200).optional().openapi({
    description:
      "includeMissed only: most missed PRs listed (default 50, max 200). missedTotal is the full count.",
    example: 50,
  }),
});

export const TrendsQuerySchema = RepoDateRangeQuerySchema.extend({
  groupBy: z.enum(["day", "week", "hour"]).optional().openapi({
    description: "Time-series grouping granularity",
    example: "day",
  }),
});

// ─── Adherence read query schemas ────────────────────────────────────────────

const AdherenceCommandSchema = z.enum(["dev-task", "review", "patch", "merge"]);

/** Filters the adherence reads share: one repo, one command, one agent. */
const AdherenceFilterQuerySchema = z.object({
  repo: RepoFilterQuerySchema.shape.repo.openapi({
    description:
      "Only runs of this repo (org/repo). The admin read takes one repo, so naming several is a 400. Echoed in meta.filters.repo.",
    example: "app-vitals/shipwright",
  }),
  command: AdherenceCommandSchema.optional().openapi({
    description:
      "One command only (dev-task, review, patch or merge). Echoed in meta.filters.command.",
  }),
  agent: z.string().min(1).optional().openapi({
    description: "Only runs of this agent id. Echoed in meta.filters.agent.",
    example: "agent_123",
  }),
});

/** Adherence trend: range, filters and the bucket width. */
export const AdherenceTrendQuerySchema = DateRangeQuerySchema.extend(
  AdherenceFilterQuerySchema.shape,
).extend({
  groupBy: z.enum(["day", "week"]).optional().openapi({
    description:
      "Bucket width by run start: week (default, Monday-anchored UTC) or day.",
    example: "week",
  }),
});

/** Adherence period comparison: range, filters, `compare` and a run floor. */
export const AdherenceCompareQuerySchema = DateRangeQuerySchema.extend(
  AdherenceFilterQuerySchema.shape,
)
  .extend(CompareQuerySchema.shape)
  .extend({
    minRuns: z.coerce.number().int().min(1).optional().openapi({
      description:
        "Runs each period needs before steps and splits are returned (admin default 20); below it the response is enoughData: false with counts only.",
      example: 20,
    }),
  });

/** Skipped-step rows: range, filters and paging. */
export const AdherenceSkippedQuerySchema = DateRangeQuerySchema.extend(
  AdherenceFilterQuerySchema.shape,
).extend({
  limit: z.coerce.number().int().min(1).max(1000).optional().openapi({
    description: "Page size (default 100, max 1000).",
    example: 100,
  }),
  offset: z.coerce.number().int().min(0).optional().openapi({
    description: "Rows to skip (default 0).",
    example: 0,
  }),
});

/** Every run on one task or PR. The range is optional here (absent = all time). */
export const AdherenceRunsQuerySchema = DateRangeQuerySchema.extend({
  itemId: z.string().min(1).openapi({
    description: "Task id or PR record id.",
    example: "T-1.2",
  }),
  command: AdherenceCommandSchema.optional().openapi({
    description: "One command only. Omitted = dev-task, review and patch.",
  }),
});

// ─── Response schemas ─────────────────────────────────────────────────────────

/** Change from the previous period to the current one, per figure. */
export const ChangeSchema = z
  .object({
    absolute: z.number().nullable().openapi({
      description: "current - previous; null when either figure is unknown.",
    }),
    relative: z.number().optional().openapi({
      description:
        "(current - previous) / |previous| as a percent, 2 decimals. Omitted when the previous figure is zero or either is unknown.",
    }),
  })
  .openapi("Change");

/** `meta.compare`: the two periods a `compare=previous` response covers. */
const CompareMetaSchema = z
  .object({
    mode: z.literal("previous"),
    current: z.object({ from: z.string(), to: z.string() }),
    previous: z.object({
      from: z.string().openapi({ example: "2026-03-25T07:00:00.000Z" }),
      to: z.string().openapi({ example: "2026-04-01T06:59:59.999Z" }),
    }),
  })
  .optional()
  .openapi("CompareMeta", {
    description:
      "Present only with compare=previous: the current period and the equal-length period immediately before it (inclusive LA days).",
  });

const SummaryFiguresSchema = z.object({
  tasksCompleted: z.number().int(),
  tasksBlocked: z.number().int(),
  taskBlockedRate: z.number().nullable(),
  avgCycleTimeHours: z.number().nullable(),
  avgEstimatedHours: z.number().nullable(),
  ciGatesTotal: z.number().int(),
  ciFirstPass: z.number().int(),
  ciFirstPassRate: z.number().nullable(),
  avgFixAttempts: z.number().nullable(),
  simplifyTotal: z.number().int(),
  simplifyTotalFixes: z.number(),
  simplifyTotalDry: z.number(),
  simplifyTotalDeadCode: z.number(),
  simplifyTotalNaming: z.number(),
  simplifyTotalComplexity: z.number(),
  simplifyTotalConsistency: z.number(),
  cleanFirstReviewTotal: z.number().int(),
  cleanFirstReviewClean: z.number().int(),
  cleanFirstReviewRate: z.number().nullable(),
  shipwrightPrsMerged: z.number().int(),
  mergedPrsTotal: z.number().int().openapi({
    description: "All merged PRs in range (the share denominator)",
  }),
  shipwrightShare: z.number().nullable().openapi({
    description:
      "shipwrightPrsMerged / mergedPrsTotal as a percentage; null when no PR merged in range",
  }),
  shipwrightPrsMerged7d: z.number().int().openapi({
    description:
      "Merged Shipwright PRs in the last 7 days, independent of the selected range",
  }),
  cronTasksCreated: z.number().int().nullable().openapi({
    description:
      "Tasks created by system crons in range (equals the system-crons table sum); null when unavailable or on the public surface",
  }),
  cronTasksShipped: z.number().int().nullable().openapi({
    description: "Of cronTasksCreated, how many shipped a PR",
  }),
  avgMergeToDeployedHours: z.number().nullable().openapi({
    description:
      "Mean merge-to-deployed hours over tasks with both timestamps; null when none",
  }),
  mergeToDeployedTasks: z.number().int(),
  waitingOnPersonCount: z.number().int().nullable().openapi({
    description:
      "Waiting tasks on the sessions waiting list. Session-scoped: waiting tasks with no session are not visible there. Null on the public surface or when unavailable",
  }),
  noCoverageRepos: z.array(z.string()).nullable().openapi({
    description:
      "Repos that merged PRs in range and have no coverage snapshot; null when coverage is unavailable",
  }),
  complexityDist: z.object({
    c1: z.number().int(),
    c2: z.number().int(),
    c3: z.number().int(),
    c4: z.number().int(),
    c5: z.number().int(),
  }),
});

export const SummaryResultSchema = SummaryFiguresSchema.extend({
  previous: SummaryFiguresSchema.optional().openapi({
    description:
      "compare=previous only: the same figures for the equal-length period immediately before the range.",
  }),
  change: z.record(z.string(), ChangeSchema).optional().openapi({
    description:
      "compare=previous only: absolute and relative change per rate and count (not the complexity distribution, the no-coverage list, the fixed 7-day figure or the live waiting-on-a-person count).",
  }),
}).openapi("SummaryResult");

const TrendsPeriodSchema = z.object({
  period: z.string(),
  tasksCompleted: z.number().int(),
  ciGates: z.number().int(),
  ciFirstPass: z.number().int(),
  ciFirstPassCount: z.number().int(),
  simplifyPasses: z.number().int(),
  simplifyFixes: z.number(),
  tasksBlocked: z.number().int(),
  cleanFirstReviewTotal: z.number().int(),
  tasksStarted: z.number().int(),
  cleanFirstReviewClean: z.number().int(),
  avgEstimatedHours: z.number().nullable(),
  avgFixAttempts: z.number().nullable(),
  avgCycleTimeHours: z.number().nullable(),
  shipwrightPrsMerged: z.number().int(),
  simplifyTotalDry: z.number(),
  simplifyTotalDeadCode: z.number(),
  simplifyTotalNaming: z.number(),
  simplifyTotalComplexity: z.number(),
  simplifyTotalConsistency: z.number(),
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
    cleanFirstReviewTotal: z.number().int().openapi({ example: 4 }),
    cleanFirstReviewClean: z.number().int().openapi({ example: 3 }),
    cleanFirstReviewRate: z.number().nullable().openapi({ example: 75 }),
  })
  .openapi("FeatureMetric");

export const FeaturesResultSchema = z
  .object({
    features: z.array(FeatureMetricSchema),
  })
  .openapi("FeaturesResult");

// ─── Merged-PRs-by-repo schemas (POM-2.1) ────────────────────────────────────

export const MergedPrsQuerySchema = ComparableQuerySchema.extend({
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
// docs/metrics-api-responses.md for the full explanation.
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
    previous: z
      .object({
        from: z.string(),
        to: z.string(),
        repos: z.array(MergedPrsRepoSchema),
        trend: z.array(MergedPrsTrendPointSchema),
      })
      .optional()
      .openapi({
        description:
          "compare=previous only: the same repos and trend for the equal-length period immediately before the range.",
      }),
    change: z
      .object({
        total: ChangeSchema,
        byOrigin: z.record(z.string(), ChangeSchema),
        repos: z.array(z.object({ repo: z.string(), total: ChangeSchema })),
      })
      .optional()
      .openapi({
        description:
          "compare=previous only: change in merged PRs overall, per origin and per repo (a repo in either period).",
      }),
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
        "True when the latest snapshot is more than 7 days old or was recorded under an older catalogue version.",
    }),
    catalogueVersion: z.number().int().nullable().openapi({ example: 3 }),
    rescorePending: z.boolean().openapi({
      description:
        "True when the latest snapshot is from an older catalogue version and awaits a re-score.",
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
    catalogueVersions: z.array(z.number().int()).openapi({ example: [2, 3] }),
    catalogueChange: z.boolean().openapi({
      description:
        "True when the bucket includes a snapshot from an older catalogue version.",
    }),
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
    rescorePendingCount: z.number().int().openapi({ example: 0 }),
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

// ─── Reviewers schemas (metrics-quality-tab 5.6) ─────────────────────────────

const ReviewerRowSchema = z
  .object({
    reviewerType: z.string().openapi({ example: "shipwright:code-reviewer" }),
    passes: z.number().int().openapi({ example: 12 }),
    returned: z.number().int().openapi({ example: 20 }),
    survived: z.number().int().openapi({ example: 15 }),
    posted: z.number().int().openapi({ example: 10 }),
    caughtAlone: z.number().int().openapi({ example: 4 }),
    alsoRaised: z.number().int().openapi({ example: 6 }),
    findingsPerPass: z.number().nullable().openapi({
      example: 1.67,
      description: "returned / passes; null when the reviewer has no passes.",
    }),
    shareUpheld: z
      .object({
        survived: z.number().int(),
        returned: z.number().int(),
        ratio: z.number().nullable().openapi({
          example: 0.75,
          description: "survived / returned; null when nothing was returned.",
        }),
      })
      .openapi({
        description:
          "Share of the reviewer's findings that survived verification.",
      }),
    ranWhenConfigured: z
      .object({ available: z.literal(false), value: z.null() })
      .openapi({
        description:
          "Not available: the adherence summary does not carry whether the reviewer ran when configured.",
      }),
  })
  .openapi("ReviewerRow");

export const ReviewersResultSchema = z
  .object({ reviewers: z.array(ReviewerRowSchema) })
  .openapi("ReviewersResult");

// ─── Blocked work schema (block-reasons 4.2) ─────────────────────────────────

export const BlocksQuerySchema = RepoDateRangeQuerySchema.extend({
  subjectKind: z.enum(["task", "pull_request"]).optional().openapi({
    description: "Only blocks of tasks or of PR records; omitted means both.",
    example: "task",
  }),
});

const blockGroupFields = {
  episodes: z.number().int(),
  open: z.number().int(),
  totalDurationMs: z.number().int(),
  medianDurationMs: z.number().int(),
  p90DurationMs: z.number().int(),
};

const blockShareSchema = z.object({
  count: z.number().int().openapi({ example: 5 }),
  total: z.number().int().openapi({ example: 60 }),
  ratio: z.number().nullable().openapi({
    example: 0.083,
    description: "count / total; null when the total is zero.",
  }),
});

export const BlockedWorkResultSchema = z
  .object({
    headline: z.object({
      blocks: z.number().int().openapi({ example: 74 }),
      openNow: z.number().int().openapi({
        example: 3,
        description: "Blocks started in the range that are still open.",
      }),
      named: z.object({
        count: z.number().int().openapi({ example: 61 }),
        total: z.number().int().openapi({ example: 74 }),
        ratio: z.number().nullable().openapi({
          example: 0.82,
          description: "count / total; null when there are no blocks.",
        }),
      }),
    }),
    categories: z.array(
      z.object({
        category: z.string().openapi({ example: "ci" }),
        ...blockGroupFields,
        codes: z.array(
          z.object({
            code: z.string().openapi({ example: "main_red" }),
            resolver: z.string().nullable().openapi({
              example: "either",
              description:
                "Who is expected to clear it; null when the task store does not send it.",
            }),
            ...blockGroupFields,
          }),
        ),
      }),
    ),
    trend: z.array(
      z.object({
        weekStart: z.string().openapi({ example: "2026-11-30" }),
        blocks: z.number().int(),
        unnamed: z.number().int(),
        categories: z.array(
          z.object({
            category: z.string(),
            episodes: z.number().int(),
            totalDurationMs: z.number().int(),
          }),
        ),
      }),
    ),
    unnamedTexts: z.array(
      z.object({
        text: z.string().openapi({
          example: "patch dispatch made no progress at <n>",
        }),
        count: z.number().int(),
      }),
    ),
    waitingOnDependency: z.number().int().openapi({
      description:
        "Tasks waiting on an earlier task now (not part of the range, and not blocked).",
    }),
    reasonSources: z
      .object({
        sent: blockShareSchema,
        parsed: blockShareSchema,
        missing: blockShareSchema,
        notRecorded: z.number().int().openapi({
          example: 14,
          description:
            "Blocks with no recorded source; left out of every total here.",
        }),
        missingByMethod: z.array(
          blockShareSchema.extend({
            method: z.string().openapi({
              example: "update",
              description:
                "Writing method; `unknown` when none was stored. `total` is all `missing` blocks.",
            }),
          }),
        ),
      })
      .nullable()
      .openapi({
        description:
          "How the reasons of the same blocks arrived: a code the writer `sent`, one `parsed` from the text, or `missing`. Each share is out of the blocks with a recorded source. Null when the task store does not report it.",
      }),
  })
  .openapi("BlockedWorkResult");

// ─── Adherence schema (metrics-quality-tab 5.8) ──────────────────────────────

const AdherenceStepSchema = z.object({
  stepNumber: z.string().openapi({ example: "1" }),
  title: z.string(),
  proofKind: z.string().openapi({ example: "apiCall" }),
  followed: z.number().int(),
  skipped: z.number().int(),
  skippedWithReason: z.number().int(),
  skippedNoReason: z.number().int(),
  // Optional: an older admin service does not send the no-reason split.
  skippedNoReasonGiven: z.number().int().optional(),
  skippedNotRecorded: z.number().int().optional(),
  skippedWithReasonBySource: z.record(z.string(), z.number().int()),
  unmeasured: z.number().int(),
});

export const AdherenceResultSchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    accountId: z.string().nullable(),
    commands: z.array(
      z.object({
        command: z.string().openapi({ example: "dev-task" }),
        runs: z.number().int(),
        adherentRuns: z.number().int(),
        notJudgedRuns: z.number().int().optional(),
        steps: z.array(AdherenceStepSchema),
        truncated: z.literal(true).optional(),
      }),
    ),
    truncated: z.literal(true).optional(),
  })
  .openapi("AdherenceResult");

// ─── Adherence trend / compare / skipped / runs (admin payloads, passed through)

const AdherenceTrendBucketSchema = z.object({
  bucketStart: z.string().openapi({ example: "2026-01-05" }),
  runs: z.number().int(),
  adherentRuns: z.number().int(),
  notJudgedRuns: z.number().int(),
  rate: z.number().nullable(),
  steps: z.array(AdherenceStepSchema),
});

export const AdherenceTrendResultSchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    accountId: z.string().nullable(),
    bucket: z.enum(["day", "week"]),
    repo: z.string().nullable(),
    agent: z.string().nullable(),
    commands: z.array(
      z.object({
        command: z.string().openapi({ example: "dev-task" }),
        buckets: z.array(AdherenceTrendBucketSchema),
        truncated: z.literal(true).optional(),
      }),
    ),
    truncated: z.literal(true).optional(),
  })
  .openapi("AdherenceTrendResult");

const AdherenceComparePeriodSchema = z.object({
  from: z.string(),
  to: z.string(),
  runs: z.number().int(),
  adherentRuns: z.number().int(),
  notJudgedRuns: z.number().int(),
  rate: z.number().nullable(),
});

export const AdherenceCompareResultSchema = z
  .object({
    command: z.string().openapi({ example: "dev-task" }),
    accountId: z.string().nullable(),
    repo: z.string().nullable(),
    agent: z.string().nullable(),
    minRuns: z.number().int(),
    enoughData: z.boolean(),
    current: AdherenceComparePeriodSchema,
    baseline: AdherenceComparePeriodSchema,
    change: z.object({ rate: z.number().nullable(), runs: z.number() }),
    steps: z
      .array(
        z.object({ stepNumber: z.string(), title: z.string() }).passthrough(),
      )
      .optional()
      .openapi({
        description:
          "Per required step, skipped count and share per period, ordered by contribution; absent when enoughData is false.",
      }),
    splits: z.record(z.string(), z.array(z.unknown())).optional(),
    truncated: z.literal(true).optional(),
  })
  .openapi("AdherenceCompareResult");

export const AdherenceSkippedResultSchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    accountId: z.string().nullable(),
    command: z.string().nullable(),
    repo: z.string().nullable(),
    agent: z.string().nullable(),
    total: z.number().int(),
    limit: z.number().int(),
    offset: z.number().int(),
    nextOffset: z.number().int().nullable(),
    rows: z.array(
      z.object({
        command: z.string(),
        runId: z.string(),
        startedAt: z.string().nullable(),
        repo: z.string().nullable(),
        prNumber: z.number().int().nullable(),
        stepNumber: z.string(),
        title: z.string(),
        status: z.enum(["skipped", "unmeasured"]),
        reason: z.string().nullable(),
        reasonSource: z.string().nullable(),
      }),
    ),
  })
  .openapi("AdherenceSkippedResult");

export const AdherenceRunsResultSchema = z
  .object({
    itemId: z.string(),
    accountId: z.string().nullable(),
    command: z.string().nullable(),
    runs: z.array(
      z
        .object({
          runId: z.string(),
          command: z.string(),
          startedAt: z.string().nullable(),
          pr: z
            .object({ repo: z.string().nullable(), number: z.number().int() })
            .nullable(),
          state: z.enum(["counted", "did nothing", "exempt"]),
          steps: z.array(
            z
              .object({
                stepNumber: z.string(),
                title: z.string(),
                status: z.enum(["ran", "skipped", "unmeasured"]),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
    ),
  })
  .openapi("AdherenceRunsResult");

// ─── Run summary schema ──────────────────────────────────────────────────────

const RunsSummaryGroupShape = {
  runs: z.number().int(),
  costUsd: z.number(),
  tokens: z.object({
    input: z.number().int(),
    output: z.number().int(),
    cacheRead: z.number().int(),
    cacheCreation: z.number().int(),
    total: z.number().int(),
  }),
  durationMs: z.number().int(),
};

export const RunsSummaryResultSchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    accountId: z.string().nullable(),
    totals: z.object(RunsSummaryGroupShape),
    byCommand: z.array(
      z.object({
        command: z.string().openapi({ example: "shipwright-dev-task" }),
        ...RunsSummaryGroupShape,
      }),
    ),
    byAgent: z.array(
      z.object({ agentId: z.string(), ...RunsSummaryGroupShape }),
    ),
    byDay: z.array(
      z.object({
        day: z.string().openapi({ example: "2026-06-18" }),
        ...RunsSummaryGroupShape,
      }),
    ),
    truncated: z.literal(true).optional(),
  })
  .openapi("RunsSummaryResult");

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
    meta: z.object({ filters: AppliedFiltersSchema }).optional(),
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

// ─── Stage by stage (Quality tab) ─────────────────────────────────────────────

const StageNumberSchema = z
  .object({
    value: z.number().nullable().openapi({
      description:
        "The number, or null when not available (source summary missing or empty denominator). Never 0 for unknown.",
    }),
    unit: z.enum(["count", "share", "average", "hours"]),
    numerator: z.number().nullable(),
    denominator: z.number().nullable(),
    note: z.string().optional(),
  })
  .openapi("StageNumber");

export const StageResultSchema = z
  .object({
    from: z.string().openapi({ example: "2026-11-11T08:00:00.000Z" }),
    to: z.string().openapi({ example: "2026-11-18T07:59:59.999Z" }),
    stages: z.object({
      prd: z.object({
        specsRegistered: StageNumberSchema,
        plannedTasksLinkedToSpec: StageNumberSchema,
      }),
      planSession: z.object({
        tasksPlanned: StageNumberSchema,
        cancelledOrBlocked: StageNumberSchema,
        editedAfterPlanning: StageNumberSchema,
      }),
      devTask: z.object({
        zeroCiFixAttempts: StageNumberSchema,
        avgCiFixAttempts: StageNumberSchema,
        verificationChecks: StageNumberSchema,
      }),
      review: z.object({
        cleanFirstReview: StageNumberSchema,
        timeToReviewHours: StageNumberSchema,
        findingsPerReview: StageNumberSchema,
      }),
      patch: z.object({
        patchRoundsPerPr: StageNumberSchema,
        blockedAfterRepeatedCiFailures: StageNumberSchema,
      }),
      ship: z.object({
        readyToMergeToMergedHours: StageNumberSchema,
        mergedToDeployedHours: StageNumberSchema,
      }),
    }),
    meta: z.object({
      generatedAt: z.string().openapi({ example: "2026-11-18T12:00:00.000Z" }),
      filters: AppliedFiltersSchema,
    }),
  })
  .openapi("StageResult");

// ─── Perfect PR (Quality tab) ─────────────────────────────────────────────────

const PartTallySchema = z
  .object({
    pass: z.number().int(),
    miss: z.number().int(),
    unknown: z.number().int().openapi({
      description: "Reported separately; never counted as pass or miss.",
    }),
    rate: z.number().nullable().openapi({
      description: "pass / (pass + miss); null when nothing is known.",
    }),
  })
  .openapi("PerfectPrPart");

const WeekBucketSchema = z
  .object({
    week: z.string().openapi({
      example: "2026-11-09",
      description:
        "First day of the bucket: a Monday for groupBy=week, the day itself for groupBy=day.",
    }),
    perfect: z.number().int(),
    missed: z.number().int(),
    final: z.number().int().openapi({ description: "perfect + missed" }),
    blank: z.number().int(),
    closedWithoutMerge: z.number().int(),
  })
  .openapi("PerfectPrWeek");

const PerfectPrFiguresSchema = z.object({
  from: z.string().openapi({ example: "2026-11-11T08:00:00.000Z" }),
  to: z.string().openapi({ example: "2026-11-18T07:59:59.999Z" }),
  headline: z.object({
    perfect: z.number().int(),
    missed: z.number().int(),
    final: z.number().int(),
    rate: z.number().nullable().openapi({
      description:
        "perfect / (perfect + missed); blank and closed-without-merge are in neither side.",
    }),
  }),
  parts: z.object({
    commits: PartTallySchema,
    ci: PartTallySchema,
    review: PartTallySchema,
  }),
  blank: z.number().int(),
  closedWithoutMerge: z.number().int(),
  strict: z.object({
    perfect: z.number().int(),
    known: z.number().int(),
    rate: z.number().nullable(),
  }),
  trend: z.object({
    groupBy: z.enum(["day", "week"]),
    weeks: z.array(WeekBucketSchema),
    releases: z.array(
      z.object({ version: z.string(), firstSeenAt: z.string() }),
    ),
  }),
  meta: z.object({
    generatedAt: z.string().openapi({ example: "2026-11-18T12:00:00.000Z" }),
    filters: AppliedFiltersSchema,
    compare: CompareMetaSchema,
  }),
});

const PerfectPrGroupSchema = z
  .object({
    key: z.string().openapi({
      description: "The repo (org/name) or the account id.",
      example: "org/alpha",
    }),
    headline: PerfectPrFiguresSchema.shape.headline,
    parts: PerfectPrFiguresSchema.shape.parts,
  })
  .openapi("PerfectPrGroup");

const MissedPrSchema = z
  .object({
    repo: z.string(),
    prNumber: z.number().int(),
    title: z.string().nullable(),
    missedParts: z.array(z.string()).openapi({
      description: "The verdict's missed parts: commits, ci, review.",
    }),
    mergedAt: z.string().nullable(),
  })
  .openapi("PerfectPrMissed");

export const PerfectPrResultSchema = PerfectPrFiguresSchema.extend({
  groups: z.array(PerfectPrGroupSchema).optional().openapi({
    description:
      "groupBy=repo|account only: one entry per repo or account with a PR placed in the range, sorted by key. Current period only.",
  }),
  missedPrs: z.array(MissedPrSchema).optional().openapi({
    description:
      "includeMissed only: Shipwright-origin PRs with a missed verdict placed in the range, newest first, up to limit. Current period only.",
  }),
  missedTotal: z.number().int().optional().openapi({
    description: "includeMissed only: the full missed count before limit.",
  }),
  previous: PerfectPrFiguresSchema.optional().openapi({
    description:
      "compare=previous only: the same figures for the equal-length period immediately before the range.",
  }),
  change: z
    .object({
      headline: z.record(z.string(), ChangeSchema),
      blank: ChangeSchema,
      closedWithoutMerge: ChangeSchema,
      strict: z.record(z.string(), ChangeSchema),
    })
    .optional()
    .openapi({
      description:
        "compare=previous only: change in the headline, blank, closed-without-merge and strict figures.",
    }),
}).openapi("PerfectPrResult");

// ─── Sibling usefulness (Quality tab) ─────────────────────────────────────────

const SiblingScanSchema = z
  .object({
    statusCounts: z.record(z.string(), z.number().int()).openapi({
      example: { clean: 8, timeout: 1 },
      description:
        "Review passes by private-scan status; a pass with no recorded status is in none.",
    }),
    durationMs: z.object({
      p50: z.number().openapi({
        example: 1200,
        description: "Median scan duration; 0 when none was recorded.",
      }),
      p95: z.number().openapi({
        example: 4800,
        description: "95th-percentile scan duration; 0 when none was recorded.",
      }),
    }),
  })
  .openapi("SiblingScan");

const SiblingFiguresShape = {
  reviewsWithSiblingsOffered: z.number().int().openapi({ example: 9 }),
  reviewsWithSiblingOpened: z.number().int().openapi({ example: 6 }),
  advisoryFindings: z.number().int().openapi({ example: 4 }),
  advisoryVerified: z.number().int().openapi({
    example: 3,
    description: "Advisory findings the verifier substantiated.",
  }),
  verifiedShare: z.number().openapi({
    example: 0.75,
    description: "advisoryVerified / advisoryFindings; 0 when there are none.",
  }),
  advisoryNotRaisedBySameRepo: z.number().int().openapi({
    example: 2,
    description:
      "Advisory findings raised only by reviewers that opened a sibling; no same-repo reviewer raised them.",
  }),
  scan: SiblingScanSchema,
};

const SiblingUsefulnessRepoSchema = z
  .object({
    repo: z.string().openapi({ example: "org/repo" }),
    ...SiblingFiguresShape,
  })
  .openapi("SiblingUsefulnessRepo");

export const SiblingUsefulnessResultSchema = z
  .object({
    from: z.string().openapi({ example: "2026-11-11T08:00:00.000Z" }),
    to: z.string().openapi({ example: "2026-11-18T07:59:59.999Z" }),
    repos: z.array(SiblingUsefulnessRepoSchema).openapi({
      description:
        "One row per repo with review passes or advisory findings in the window, by repo name.",
    }),
    total: z.object(SiblingFiguresShape).openapi("SiblingUsefulnessTotal"),
    meta: z.object({
      generatedAt: z.string().openapi({ example: "2026-11-18T12:00:00.000Z" }),
      filters: AppliedFiltersSchema,
    }),
  })
  .openapi("SiblingUsefulnessResult");

// ─── Back to the plan (metrics-quality-tab-5.10) ──────────────────────────────

const RateSchema = z
  .object({
    pass: z.number().int().openapi({ example: 7 }),
    known: z.number().int().openapi({ example: 9 }),
  })
  .openapi("PassOutOfKnown", {
    description:
      "A rate as its numerator and denominator: tasks that passed out of tasks with a known result.",
  });

const OutcomeGroupSchema = z
  .object({
    key: z.string().nullable().openapi({
      example: "3",
      description:
        "The planned complexity or model; null for tasks that carry none.",
    }),
    tasks: z.number().int().openapi({
      description:
        "Every task in the group, including tasks with no pull request or no final verdict.",
    }),
    commits: RateSchema,
    ci: RateSchema,
    review: RateSchema,
    overall: RateSchema,
  })
  .openapi("BackToThePlanGroup");

const PlanRowSchema = z
  .object({
    planDocumentId: z.string(),
    session: z.string().nullable(),
    pluginVersion: z.string().nullable(),
    model: z.string().nullable(),
    ranBy: z.string().nullable(),
    stamped: z.boolean().openapi({
      description: "False when the plan carries no stamp (unstamped).",
    }),
    tasks: z.number().int(),
    perfect: RateSchema,
    editedAfterPlanning: z
      .object({
        edited: z.number().int().openapi({
          example: 3,
          description: "The plan's tasks edited after planning in the period.",
        }),
        tasks: z.number().int().openapi({
          example: 12,
          description: "The plan's tasks in the period (the denominator).",
        }),
      })
      .nullable()
      .openapi({
        description:
          "Edited after planning out of the plan's tasks; null when the task store's summary is missing or its call fails (not available).",
      }),
  })
  .openapi("BackToThePlanPlan");

export const BackToThePlanResultSchema = z
  .object({
    from: z.string().openapi({ example: "2026-11-11T08:00:00.000Z" }),
    to: z.string().openapi({ example: "2026-11-18T07:59:59.999Z" }),
    byComplexity: z.array(OutcomeGroupSchema),
    byEntryPoint: z.array(OutcomeGroupSchema).openapi({
      description:
        "Tasks grouped by starting point, derived on read: prd (plan and spec document), plan-session (plan, no spec), cron, skill, task (made by hand) or unknown (no origin). A task on a pull request takes the starting point of that pull request's first task. Same shape as byComplexity; the key is never null.",
    }),
    byModel: z.array(OutcomeGroupSchema),
    plans: z.array(PlanRowSchema),
    meta: z.object({
      generatedAt: z.string().openapi({ example: "2026-11-18T12:00:00.000Z" }),
      filters: AppliedFiltersSchema,
      accountId: z.string().nullable(),
    }),
  })
  .openapi("BackToThePlanResult");

// ─── Response envelope schema ─────────────────────────────────────────────────

const MetaSchema = z
  .object({
    dateRange: z.object({
      from: z.string().openapi({ example: "2026-04-01T00:00:00.000Z" }),
      to: z.string().openapi({ example: "2026-04-07T23:59:59.999Z" }),
    }),
    generatedAt: z.string().openapi({ example: "2026-04-03T12:00:00.000Z" }),
    queryTimeMs: z.number().openapi({ example: 42 }),
    filters: AppliedFiltersSchema,
    compare: CompareMetaSchema,
    accountId: z.string().nullable().optional().openapi({
      description:
        "Account the request was scoped to; null for the caller's full set. Omitted on public routes.",
    }),
  })
  .openapi("ResponseMeta");

export type ResponseMeta = z.infer<typeof MetaSchema>;
