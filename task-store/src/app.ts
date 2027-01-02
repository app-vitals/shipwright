/**
 * task-store/src/app.ts
 * Compose the task-store Hono app from injected services.
 *
 * The factory accepts service interfaces (not concrete classes) so tests can
 * inject in-memory fakes without a real database. Production wiring in main.ts
 * passes the real TaskService / TaskTokenService backed by PrismaClient.
 *
 * Mount order:
 *   GET /health        — unauthenticated liveness probe (DB-independent)
 *   GET /health/ready  — unauthenticated readiness probe (DB-aware, via
 *                        the injected `checkDbReady` dep)
 *   * /*               — bearer auth middleware (everything else)
 *   * /tasks/*         — task CRUD + claim/heartbeat/complete/fail/release
 *   * /tokens/*        — token create/list/revoke
 *   * /whoami          — the calling token's own readOnly and agentId
 *   * /documents/* — register/list/patch planning documents (PLU-2.2)
 *   * /verification-checks/* — record/list structured per-check verification outcomes
 *   * /block-episodes/* — read block episodes and their summary
 *   * /review-findings — paged review-finding list for export
 *   * /task-summaries/* — task summaries (edited after planning)
 *   * /coverage-snapshots/* — record/list per-commit test-coverage snapshots
 *   * /readiness/summary — fleet readiness roll-up (RDY-4.1)
 *   * /readiness/catalogue — static readiness catalogue text (RDY-13.2)
 *   * /prs/:id/review-passes — record/list per-reviewer review outcomes and findings
 *   * /review-passes/summary — per-reviewer-type review-pass summary
 *   * /readiness-snapshots/* — record/list per-commit agent-readiness snapshots
 *   * /cron-runs/* — append/list per-repo system-cron run records
 *   * /patrol-findings/* — batch-upsert/list cross-run patrol findings
 *   * /system-crons/*  — system-cron definitions + idempotent fire (admin-only)
 *
 * Thrown ApiError subclasses are mapped to HTTP responses by the onError hook.
 */

import { hostname } from "node:os";
import {
  currentRouteContext,
  isPoolTimeoutError,
  type PoolLike,
  poolErrorContext,
  routeContextMiddleware,
} from "@app-vitals/agent-lib/pool-observability";
import { callerLabel } from "@app-vitals/agent-lib/request-context";
import {
  buildSentryInitOptions,
  type ErrorCapturingClient,
} from "@app-vitals/agent-lib/sentry";
import { sentry } from "@sentry/hono/bun";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { matchedRoutes } from "hono/route";
import { assertAdminForbidden } from "./access-policy.ts";
import type { AccountLookup } from "./account-lookup.ts";
import type { AdherenceFactReadServiceLike } from "./adherence-fact-read-service.ts";
import type { AdvisorySiblingFindingReadServiceLike } from "./advisory-sibling-finding-read-service.ts";
import {
  createBearerAuthMiddleware,
  type ScopeResolver,
  type TaskStoreAuthEnv,
} from "./auth.ts";
import type { BlockEpisodeReadServiceLike } from "./block-episode-service.ts";
import type { BlockedSummaryServiceLike } from "./blocked-summary-service.ts";
import type { CiResultReadServiceLike } from "./ci-result-read-service.ts";
import type { CoverageSnapshotServiceLike } from "./coverage-snapshot-service.ts";
import type { DocumentServiceLike } from "./document-service.ts";
import type { EditedAfterPlanningServiceLike } from "./edited-after-planning-service.ts";
import {
  AccountChoiceRequiredError,
  ApiError,
  ConflictError,
} from "./errors.ts";
import type { GateEventReadServiceLike } from "./gate-event-read-service.ts";
import { taskListMetricAttributes } from "./lib/task-list-metric-attributes.ts";
import type { PatrolFindingServiceLike } from "./patrol-finding-service.ts";
import type { PoolMetrics } from "./pool-metrics.ts";
import type { PullRequestServiceLike } from "./pull-request-service.ts";
import type { ReadinessSnapshotServiceLike } from "./readiness-snapshot-service.ts";
import type { ReadinessSummaryServiceLike } from "./readiness-summary-service.ts";
import type { RepoCronRunServiceLike } from "./repo-cron-run-service.ts";
import type { ReviewFindingReadServiceLike } from "./review-finding-read-service.ts";
import type { ReviewFindingSummaryServiceLike } from "./review-finding-summary-service.ts";
import type { ReviewPassServiceLike } from "./review-pass-service.ts";
import type { ReviewPassSiblingUsageReadServiceLike } from "./review-pass-sibling-usage-read-service.ts";
import type { ReviewPassSummaryServiceLike } from "./review-pass-summary-service.ts";
import { createAdherenceFactsRoutes } from "./routes/adherence-facts.ts";
import { createAdvisorySiblingFindingsRoutes } from "./routes/advisory-sibling-findings.ts";
import { createBlockEpisodesRoutes } from "./routes/block-episodes.ts";
import { createBlockedSummaryRoutes } from "./routes/blocked-summary.ts";
import { createCiResultReadRoutes } from "./routes/ci-result-reads.ts";
import { createCoverageSnapshotsRoutes } from "./routes/coverage-snapshots.ts";
import { createCronRunsRoutes } from "./routes/cron-runs.ts";
import { createDocumentsRoutes } from "./routes/documents.ts";
import { createGateEventsRoutes } from "./routes/gate-events.ts";
import { createPatrolFindingsRoutes } from "./routes/patrol-findings.ts";
import { createPrsRoutes } from "./routes/prs.ts";
import { createReadinessCatalogueRoutes } from "./routes/readiness-catalogue.ts";
import { createReadinessSnapshotsRoutes } from "./routes/readiness-snapshots.ts";
import { createReadinessSummaryRoutes } from "./routes/readiness-summary.ts";
import { createReviewFindingsRoutes } from "./routes/review-findings.ts";
import { createReviewPassSiblingUsageRoutes } from "./routes/review-pass-sibling-usage.ts";
import { createReviewPassSummaryRoutes } from "./routes/review-pass-summary.ts";
import { createSessionsRoutes } from "./routes/sessions.ts";
import { createSystemCronsRoutes } from "./routes/system-crons.ts";
import { createTaskSummariesRoutes } from "./routes/task-summaries.ts";
import { createTasksRoutes } from "./routes/tasks.ts";
import { createTokensRoutes } from "./routes/tokens.ts";
import { createWhoamiRoutes } from "./routes/whoami.ts";
import { createVerificationChecksRoutes } from "./routes/verification-checks.ts";
import type { SessionPlanServiceLike } from "./session-plan-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { SystemCronServiceLike } from "./system-cron-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";
import type { VerificationCheckServiceLike } from "./verification-check-service.ts";

/** No-op PullRequestService used when the feature is not wired up in a test context. */
const noopPrService: PullRequestServiceLike = {
  async list() {
    return { prs: [], total: 0, limit: 50 };
  },
  async get() {
    return null;
  },
  async listCiResults() {
    return [];
  },
  async update() {
    return {} as never;
  },
  async claim() {
    return { status: 201 as const, record: {} as never };
  },
  async heartbeat() {
    return {} as never;
  },
  async complete() {
    return {} as never;
  },
  async patch() {
    return {} as never;
  },
  async release() {
    return {} as never;
  },
  async recordSkip() {
    return {} as never;
  },
  async resetSkip() {
    return {} as never;
  },
  async unblock() {
    return {} as never;
  },
  async claimNext() {
    return null;
  },
  async appendFinding() {
    return {} as never;
  },
  async recordGate() {
    return {} as never;
  },
  async recordClosingMessage() {
    return {} as never;
  },
  async getEvents() {
    return { events: [], total: 0 };
  },
  async lookupBlockedPrNumbers(_pairs) {
    return new Set();
  },
  async stampOrigin(_repo, _prNumber, _data, _client?, _accountId?) {
    return {} as never;
  },
  async census() {
    return [];
  },
  async getCensusCursor() {
    return null;
  },
};

/** No-op VerificationCheckService used when the feature is not wired up in a test context. */
const noopVerificationCheckService: VerificationCheckServiceLike = {
  async record(_data) {
    return {} as never;
  },
  async listForTask(_taskId, _opts?) {
    return { checks: [], total: 0 };
  },
  async listForPr(_prId, _opts?) {
    return { checks: [], total: 0 };
  },
  async listByRepoAndCheck(_repo, _checkName, _opts?) {
    return { checks: [], total: 0 };
  },
  async listSince(_since, _opts?) {
    return { checks: [], total: 0 };
  },
  async listByQuery() {
    return { checks: [], total: 0 };
  },
  async summary() {
    return { checks: [] };
  },
};

/** Disabled DocumentService used when the feature is not wired up in a test context. */
const unwiredDocumentService: DocumentServiceLike = {
  async create() {
    throw new Error("documentService not wired");
  },
  async register() {
    throw new Error("documents are not configured");
  },
  async list() {
    return { documents: [], total: 0 };
  },
  async patch() {
    throw new Error("documents are not configured");
  },
};

/** No-op RepoCronRunService used when the feature is not wired up in a test context. */
const noopRepoCronRunService: RepoCronRunServiceLike = {
  async record(_data) {
    return {} as never;
  },
  async list(_opts?) {
    return { runs: [], total: 0 };
  },
  async latest() {
    return null;
  },
  async latestByRepo() {
    return [];
  },
};

/** No-op PatrolFindingService used when the feature is not wired up in a test context. */
const noopPatrolFindingService: PatrolFindingServiceLike = {
  async upsertBatch() {
    return [];
  },
  async list() {
    return { findings: [], total: 0 };
  },
};

/** No-op block-episode reads used when the feature is not wired up in a test context. */
const noopBlockEpisodeService: BlockEpisodeReadServiceLike = {
  async list() {
    return { episodes: [], total: 0, nextCursor: null };
  },
  async summary() {
    return {
      byReasonCode: [],
      byResolver: [],
      byEndedBy: [],
      byCategory: [],
      trend: [],
      reasonSources: {
        sent: 0,
        parsed: 0,
        missing: 0,
        notRecorded: 0,
        missingByMethod: [],
      },
    };
  },
};

/** Empty ReviewFindingReadService used when the feature is not wired up in a test context. */
const noopReviewFindingReadService: ReviewFindingReadServiceLike = {
  async list() {
    return { findings: [], total: 0, nextCursor: null };
  },
};

/** Empty ReviewFindingSummaryService used when the feature is not wired up in a test context. */
const noopReviewFindingSummaryService: ReviewFindingSummaryServiceLike = {
  async summary(_scope, filter) {
    return {
      groupBy: filter.groupBy,
      bucket: filter.bucket ?? null,
      groups: [],
      total: 0,
    };
  },
};

/** Empty AdvisorySiblingFindingReadService used when the feature is not wired up in a test context. */
const noopAdvisorySiblingFindingReadService: AdvisorySiblingFindingReadServiceLike =
  {
    async list() {
      return { findings: [], total: 0, nextCursor: null };
    },
  };

/** Empty ReviewPassSiblingUsageReadService used when the feature is not wired up in a test context. */
const noopReviewPassSiblingUsageReadService: ReviewPassSiblingUsageReadServiceLike =
  {
    async list() {
      return { rows: [], nextCursor: null };
    },
  };

/** Empty GateEventReadService used when the feature is not wired up in a test context. */
const noopGateEventReadService: GateEventReadServiceLike = {
  async list() {
    return { events: [], nextCursor: null };
  },
};

/** Empty AdherenceFactReadService used when the feature is not wired up in a test context. */
const noopAdherenceFactReadService: AdherenceFactReadServiceLike = {
  async list() {
    return { phase: "tasks", tasks: [], prs: [], nextCursor: null };
  },
};

/** Empty BlockedSummaryService used when the feature is not wired up in a test context. */
const noopBlockedSummaryService: BlockedSummaryServiceLike = {
  async summary() {
    return {
      totals: { tasks: 0, prs: 0, waiting: 0, mergedStillFlagged: 0 },
      waiting: { byState: [], bySession: [], byRepo: [] },
      byReasonCode: [],
      bySession: [],
      byRepo: [],
      items: [],
      limit: 100,
      nextCursor: null,
    };
  },
};

/** No-op task summary reads used when the feature is not wired up in a test context. */
const noopEditedAfterPlanningService: EditedAfterPlanningServiceLike = {
  async summary() {
    return { editedAfterPlanning: 0 };
  },
};

/** No-op CoverageSnapshotService used when the feature is not wired up in a test context. */
const noopCoverageSnapshotService: CoverageSnapshotServiceLike = {
  async record(_data) {
    return {} as never;
  },
  async list(_opts?) {
    return { snapshots: [], total: 0 };
  },
  async latest() {
    return [];
  },
};

/** No-op ReadinessSnapshotService used when the feature is not wired up in a test context. */
const noopReadinessSnapshotService: ReadinessSnapshotServiceLike = {
  async record(_data) {
    return {} as never;
  },
  async list(_opts?) {
    return { snapshots: [], total: 0 };
  },
  async latest() {
    return [];
  },
};

/** Empty CiResultReadService used when the feature is not wired up in a test context. */
const noopCiResultReadService: CiResultReadServiceLike = {
  async list() {
    return { results: [], total: 0, nextCursor: null };
  },
  async summary() {
    return { groups: [] };
  },
};

/** Empty ReviewPassSummaryService used when the feature is not wired up in a test context. */
const noopReviewPassSummaryService: ReviewPassSummaryServiceLike = {
  async summary() {
    return { reviewers: [] };
  },
};

/** Empty ReadinessSummaryService used when the feature is not wired up in a test context. */
const noopReadinessSummaryService: ReadinessSummaryServiceLike = {
  async summary() {
    const levelDistribution = {
      "0": 0,
      "1": 0,
      "2": 0,
      "3": 0,
      "4": 0,
      "5": 0,
    };
    return {
      changeWindowDays: 30,
      percentAtOrAboveFloor: null,
      repoCount: 0,
      staleCount: 0,
      rescorePendingCount: 0,
      levelDistribution,
      repos: [],
      trend: [],
    };
  },
};

/** Disabled SystemCronService used when the feature is not wired up in a test context. */
const unwiredSystemCronService: SystemCronServiceLike = {
  assertCanWrite(principal) {
    assertAdminForbidden(principal, "system-cron routes are admin-only");
  },
  async list() {
    return [];
  },
  async create(principal) {
    assertAdminForbidden(principal, "system-cron routes are admin-only");
    throw new Error("system crons are not configured");
  },
  async update(principal) {
    assertAdminForbidden(principal, "system-cron routes are admin-only");
    throw new Error("system crons are not configured");
  },
  async setEnabled(principal) {
    assertAdminForbidden(principal, "system-cron routes are admin-only");
    throw new Error("system crons are not configured");
  },
  async delete(principal) {
    assertAdminForbidden(principal, "system-cron routes are admin-only");
    throw new Error("system crons are not configured");
  },
  async fire(principal) {
    assertAdminForbidden(principal, "system-cron routes are admin-only");
    throw new Error("system crons are not configured");
  },
  async lastTrigger() {
    throw new Error("system crons are not configured");
  },
  async recentTriggers() {
    throw new Error("system crons are not configured");
  },
};

export interface TaskStoreDeps {
  taskService: TaskServiceLike;
  tokenService: TokenServiceLike;
  sessionService: SessionServiceLike;
  /** PWE-3.1: POST /sessions/{slug}/plan. Unwired (throws) when omitted. */
  sessionPlanService?: SessionPlanServiceLike;
  pullRequestService?: PullRequestServiceLike;
  /** quality-recording-2.1: POST/GET /prs/:id/review-passes. Unwired (throws) when omitted. */
  reviewPassService?: ReviewPassServiceLike;
  verificationCheckService?: VerificationCheckServiceLike;
  documentService?: DocumentServiceLike;
  coverageSnapshotService?: CoverageSnapshotServiceLike;
  /** pipeline-friction-3.1: GET /block-episodes[/summary]. */
  blockEpisodeService?: BlockEpisodeReadServiceLike;
  /** metrics-quality-tab-4.1: GET /task-summaries/edited-after-planning. */
  editedAfterPlanningService?: EditedAfterPlanningServiceLike;
  readinessSnapshotService?: ReadinessSnapshotServiceLike;
  readinessSummaryService?: ReadinessSummaryServiceLike;
  /** metrics-quality-tab-4.3: GET /review-passes/summary. */
  reviewPassSummaryService?: ReviewPassSummaryServiceLike;
  /** pipeline-friction-3.2: GET /ci-results and /ci-results/summary. */
  ciResultReadService?: CiResultReadServiceLike;
  /** metrics-quality-tab-6.3: GET /review-findings. */
  reviewFindingReadService?: ReviewFindingReadServiceLike;
  reviewFindingSummaryService?: ReviewFindingSummaryServiceLike;
  advisorySiblingFindingReadService?: AdvisorySiblingFindingReadServiceLike;
  reviewPassSiblingUsageReadService?: ReviewPassSiblingUsageReadServiceLike;
  gateEventReadService?: GateEventReadServiceLike;
  /** service-layer-consolidation-15.1: GET /adherence-facts. */
  adherenceFactReadService?: AdherenceFactReadServiceLike;
  /** service-layer-consolidation-19.5: GET /blocked-summary. */
  blockedSummaryService?: BlockedSummaryServiceLike;
  repoCronRunService?: RepoCronRunServiceLike;
  patrolFindingService?: PatrolFindingServiceLike;
  systemCronService?: SystemCronServiceLike;
  /** Optional scope resolver for agent tokens — returns repos from agents service. */
  scopeResolver?: ScopeResolver;
  /**
   * multi-account-3.2: the admin account lookup by repo, used to choose the
   * account for admin-token creates of tasks, plans and planning documents
   * sent without `?accountId=` (see account-lookup.ts). Absent (no admin
   * service and no standalone account) → those creates are a 422 asking for
   * `?accountId=` (account-consistency-7.1; never the default account).
   */
  accountLookup?: AccountLookup;
  /**
   * account-consistency-7.1: the standalone account
   * (SHIPWRIGHT_TASK_STORE_ACCOUNT_ID) agent tokens get when no scope
   * resolver is configured. Absent → such agents have no access.
   */
  standaloneAccountId?: string;
  /**
   * Optional Sentry client for reporting unhandled errors. Undefined means
   * Sentry is not initialized (SENTRY_DSN unset) — onError simply skips the
   * capture call. Production wiring in main.ts passes the real `Sentry` from
   * `@sentry/bun` only when SENTRY_DSN is set.
   */
  sentryClient?: SentryClientWithMetrics;
  /**
   * Optional DB-aware readiness check backing GET /health/ready. Production
   * wiring in main.ts passes a closure over the real `prisma` instance
   * (`SELECT 1`, never throws — returns false on any failure). Omitted in
   * most tests, which default to always-ready so existing callers that don't
   * inject it are unaffected.
   */
  checkDbReady?: () => Promise<boolean>;
  /**
   * Optional pg pool. When present, pool-timeout errors captured in onError
   * carry pool stats (`pg_pool` context) plus `route` / `server_name` tags.
   */
  pool?: PoolLike;
  /** Optional pool metrics; adds last acquire latency / remove count to `pg_pool`. */
  poolMetrics?: Pick<PoolMetrics, "stats">;
}

/**
 * ErrorCapturingClient plus the optional `metrics.count` the real Sentry SDK
 * exposes. Optional so fakes without it (and Sentry-less runs) stay valid.
 */
type SentryClientWithMetrics = ErrorCapturingClient & {
  metrics?: {
    count: (
      name: string,
      value: number,
      options?: { attributes?: Record<string, string | number> },
    ) => void;
    distribution?: (
      name: string,
      value: number,
      options?: {
        unit?: string;
        attributes?: Record<string, string | number>;
      },
    ) => void;
  };
};

/**
 * Counts an expected 4xx ApiError so it stays visible without being an error
 * event. No-op when Sentry is not initialized.
 */
function countClientError(deps: TaskStoreDeps, err: ApiError): void {
  const route = currentRouteContext();
  deps.sentryClient?.metrics?.count("api_client_error", 1, {
    attributes: {
      route: route ? `${route.method} ${route.route}` : "unknown",
      status: err.statusCode,
      error_class: err.constructor.name,
    },
  });
}

/**
 * Reports an unhandled error to Sentry. Pool-timeout errors additionally carry
 * pool stats and route/server_name tags; all other errors are captured as-is.
 */
function captureUnhandled(deps: TaskStoreDeps, err: unknown): void {
  const client = deps.sentryClient;
  if (!client) return;
  if (!deps.pool || !client.withScope || !isPoolTimeoutError(err)) {
    client.captureException(err);
    return;
  }
  const pool = deps.pool;
  const route = currentRouteContext();
  // The callback runs synchronously up to its first await, so the capture
  // happens before onError returns.
  void client.withScope(async (scope) => {
    const { lastAcquireMs, removeCount } = deps.poolMetrics?.stats() ?? {};
    scope.setContext?.("pg_pool", {
      ...poolErrorContext(pool),
      ...(deps.poolMetrics ? { lastAcquireMs, removeCount } : {}),
    });
    if (route) scope.setTag("route", `${route.method} ${route.route}`);
    scope.setTag("server_name", hostname());
    client.captureException(err);
  });
}

export function createTaskStoreApp(
  deps: TaskStoreDeps,
): Hono<TaskStoreAuthEnv> {
  const app = new Hono<TaskStoreAuthEnv>();

  // Only mounted when SENTRY_DSN is set — a complete no-op otherwise, matching
  // the app's behavior with Sentry absent. `@sentry/hono`'s `sentry()`
  // middleware performs its own `Sentry.init` call internally (that's how the
  // SDK integrates with Hono), so it must be the *sole* init site — main.ts
  // does not also call `initSentry()` when serving this app. Options are
  // built via the same `buildSentryInitOptions` helper `initSentry` uses, so
  // scrub hooks / environment / service tag stay identical across services.
  const sentryInitOptions = buildSentryInitOptions({ service: "task-store" });
  if (sentryInitOptions) {
    app.use("*", sentry(app, sentryInitOptions));
  }

  // Records method + matched route per request (AsyncLocalStorage) so pool
  // holds and pool-timeout errors can be attributed to a route.
  app.use(
    "*",
    routeContextMiddleware((c) => matchedRoutes(c as unknown as Context)),
  );

  // Per-route request duration, so a stall can be attributed to a route.
  // Unmatched paths use a fixed placeholder to keep attribute cardinality low.
  app.use("*", async (c, next) => {
    const distribution = deps.sentryClient?.metrics?.distribution;
    if (!distribution) return next();
    const startedAt = performance.now();
    try {
      await next();
    } finally {
      const ms = performance.now() - startedAt;
      const matched = matchedRoutes(c as unknown as Context).filter(
        (r) => r.path !== "/*" && r.path !== "*",
      );
      const route = matched.at(-1)?.path ?? "unmatched";
      const statusClass = `${Math.floor(c.res.status / 100)}xx`;
      try {
        deps.sentryClient?.metrics?.distribution?.("http_request_ms", ms, {
          unit: "millisecond",
          attributes: {
            route,
            method: c.req.method,
            status_class: statusClass,
            // Unset when auth rejected the request before naming a caller.
            ...(route === "/tasks" && c.req.method === "GET"
              ? taskListMetricAttributes(c.get("agentId"), c.req.queries())
              : {}),
          },
        });
      } catch {
        // metrics must never affect the response
      }
    }
  });

  // Map typed errors to responses; everything else is a 500.
  app.onError((err, c) => {
    if (err instanceof ApiError) {
      if (err.statusCode < 500) countClientError(deps, err);
      const details =
        err instanceof ConflictError ||
        err instanceof AccountChoiceRequiredError
          ? err.details
          : undefined;
      return c.json({ ...details, error: err.message }, err.statusCode as 400);
    }
    // hono/@hono/zod-openapi throws a bare HTTPException (not an ApiError)
    // when the request body isn't valid JSON at all — e.g.
    // `hono/dist/validator/validator.js`'s own `c.req.json()` parse-failure
    // path. It already carries the correct client-error status (400), so
    // treat it like an ApiError: no Sentry capture, respond with its own
    // status. A >=500 HTTPException (rare — not raised by this parse path)
    // still falls through to the generic unhandled-error handling below.
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400);
    }
    captureUnhandled(deps, err);
    console.error(
      "[task-store] unhandled error (caller: %s):",
      callerLabel(c.get("caller")),
      err,
    );
    const message = err instanceof Error ? err.message : String(err);
    const status = err instanceof HTTPException ? err.status : 500;
    return c.json({ error: message }, status as 500);
  });

  // Health checks — no auth.
  //   /health       — liveness: process-alive only, independent of DB state.
  //                   A transient DB blip must never trigger a
  //                   liveness-driven restart.
  //   /health/ready — readiness: DB-aware. Used by the chart's readinessProbe
  //                   so Kubernetes doesn't route traffic to this pod before
  //                   Postgres is actually reachable. Defaults to always-ready
  //                   when `checkDbReady` is omitted.
  app.get("/health", (c) =>
    c.json({ status: "ok", service: "task-store" }, 200),
  );
  app.get("/health/ready", async (c) => {
    const ready = deps.checkDbReady ? await deps.checkDbReady() : true;
    return c.json({ status: ready ? "ok" : "not_ready" }, ready ? 200 : 503);
  });

  // Everything below requires a valid bearer token.
  app.use(
    "*",
    createBearerAuthMiddleware({
      tokenService: deps.tokenService,
      scopeResolver: deps.scopeResolver,
      standaloneAccountId: deps.standaloneAccountId,
    }),
  );

  const accountLookup = deps.accountLookup;
  app.route("/tasks", createTasksRoutes(deps.taskService, { accountLookup }));
  app.route("/tokens", createTokensRoutes(deps.tokenService));
  app.route("/whoami", createWhoamiRoutes());
  app.route(
    "/prs",
    createPrsRoutes(
      deps.pullRequestService ?? noopPrService,
      deps.reviewPassService,
    ),
  );
  app.route(
    "/sessions",
    createSessionsRoutes(deps.sessionService, deps.sessionPlanService, {
      accountLookup,
    }),
  );
  app.route(
    "/documents",
    createDocumentsRoutes(deps.documentService ?? unwiredDocumentService, {
      accountLookup,
    }),
  );
  app.route(
    "/verification-checks",
    createVerificationChecksRoutes(
      deps.verificationCheckService ?? noopVerificationCheckService,
    ),
  );
  app.route(
    "/block-episodes",
    createBlockEpisodesRoutes(
      deps.blockEpisodeService ?? noopBlockEpisodeService,
    ),
  );
  app.route(
    "/task-summaries",
    createTaskSummariesRoutes(
      deps.editedAfterPlanningService ?? noopEditedAfterPlanningService,
    ),
  );
  app.route(
    "/coverage-snapshots",
    createCoverageSnapshotsRoutes(
      deps.coverageSnapshotService ?? noopCoverageSnapshotService,
    ),
  );
  app.route(
    "/readiness-snapshots",
    createReadinessSnapshotsRoutes(
      deps.readinessSnapshotService ?? noopReadinessSnapshotService,
    ),
  );
  app.route(
    "/readiness",
    createReadinessSummaryRoutes(
      deps.readinessSummaryService ?? noopReadinessSummaryService,
    ),
  );
  app.route("/readiness", createReadinessCatalogueRoutes());
  app.route(
    "/ci-results",
    createCiResultReadRoutes(
      deps.ciResultReadService ?? noopCiResultReadService,
    ),
  );
  app.route(
    "/review-findings",
    createReviewFindingsRoutes(
      deps.reviewFindingReadService ?? noopReviewFindingReadService,
      deps.reviewFindingSummaryService ?? noopReviewFindingSummaryService,
    ),
  );
  app.route(
    "/review-findings/advisory-siblings",
    createAdvisorySiblingFindingsRoutes(
      deps.advisorySiblingFindingReadService ??
        noopAdvisorySiblingFindingReadService,
    ),
  );
  app.route(
    "/gate-events",
    createGateEventsRoutes(
      deps.gateEventReadService ?? noopGateEventReadService,
    ),
  );
  app.route(
    "/blocked-summary",
    createBlockedSummaryRoutes(
      deps.blockedSummaryService ?? noopBlockedSummaryService,
    ),
  );
  app.route(
    "/adherence-facts",
    createAdherenceFactsRoutes(
      deps.adherenceFactReadService ?? noopAdherenceFactReadService,
    ),
  );
  app.route(
    "/review-passes",
    createReviewPassSummaryRoutes(
      deps.reviewPassSummaryService ?? noopReviewPassSummaryService,
    ),
  );
  app.route(
    "/review-passes/sibling-usage",
    createReviewPassSiblingUsageRoutes(
      deps.reviewPassSiblingUsageReadService ??
        noopReviewPassSiblingUsageReadService,
    ),
  );
  app.route(
    "/cron-runs",
    createCronRunsRoutes(deps.repoCronRunService ?? noopRepoCronRunService),
  );
  app.route(
    "/patrol-findings",
    createPatrolFindingsRoutes(
      deps.patrolFindingService ?? noopPatrolFindingService,
    ),
  );
  app.route(
    "/system-crons",
    createSystemCronsRoutes(deps.systemCronService ?? unwiredSystemCronService),
  );

  return app;
}
