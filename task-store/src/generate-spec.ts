/**
 * task-store/src/generate-spec.ts
 * Core logic for generating the OpenAPI 3.1 spec for the task-store service.
 *
 * Exported as a pure function so it can be called from:
 *   - scripts/generate-task-store-spec.ts (the CLI entry point)
 *   - task-store/src/generate-spec.unit.test.ts (for automated verification)
 *
 * Instantiates the tasks, tokens, prs, and sessions sub-apps with minimal
 * stubs (no real DB, no real services), calls getOpenAPI31Document() on each,
 * and merges the results into a single OpenAPI 3.1 document.
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AdherenceFactReadServiceLike } from "./adherence-fact-read-service.ts";
import type { BlockEpisodeReadServiceLike } from "./block-episode-service.ts";
import type { BlockedSummaryServiceLike } from "./blocked-summary-service.ts";
import type { CiResultReadServiceLike } from "./ci-result-read-service.ts";
import type { CoverageSnapshotServiceLike } from "./coverage-snapshot-service.ts";
import type { DocumentServiceLike } from "./document-service.ts";
import type { EditedAfterPlanningServiceLike } from "./edited-after-planning-service.ts";
import { NotFoundError } from "./errors.ts";
import type { GateEventReadServiceLike } from "./gate-event-read-service.ts";
import type { PatrolFindingServiceLike } from "./patrol-finding-service.ts";
import type { PullRequestServiceLike } from "./pull-request-service.ts";
import type { ReadinessSnapshotServiceLike } from "./readiness-snapshot-service.ts";
import type { ReadinessSummaryServiceLike } from "./readiness-summary-service.ts";
import type { RepoCronRunServiceLike } from "./repo-cron-run-service.ts";
import type { ReviewFindingReadServiceLike } from "./review-finding-read-service.ts";
import type { ReviewFindingSummaryServiceLike } from "./review-finding-summary-service.ts";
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
import { createVerificationChecksRoutes } from "./routes/verification-checks.ts";
import { createWhoamiRoutes } from "./routes/whoami.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { SystemCronServiceLike } from "./system-cron-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";
import type { VerificationCheckServiceLike } from "./verification-check-service.ts";

// ─── Stub deps — only route definitions matter for spec generation ────────────

const stubTaskService: TaskServiceLike = {
  async closeUnstarted() {
    throw new Error("not implemented");
  },
  async markMergedByPr() {
    return { updated: [], unchanged: [], skipped: [] };
  },
  async list() {
    return { tasks: [], total: 0, limit: 50 };
  },
  async listReady() {
    return [];
  },
  async listBlocked() {
    return [];
  },
  async distinct() {
    return { sessions: [], repos: [], orgs: [] };
  },
  async get() {
    throw new NotFoundError("task not found");
  },
  async create() {
    return {} as never;
  },
  async bulk() {
    return { inserted: 0, updated: 0, skipped: [] };
  },
  async update() {
    return {} as never;
  },
  async remove() {},
  async claim() {
    return {} as never;
  },
  async heartbeat() {
    return {} as never;
  },
  async complete() {
    return {} as never;
  },
  async fail() {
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
  async recordGate() {
    return {} as never;
  },
  async recordClosingMessage() {
    return {} as never;
  },
  async getEvents() {
    return { events: [], total: 0 };
  },
};

const stubTokenService: TokenServiceLike = {
  async create() {
    return { token: {} as never, rawToken: "" };
  },
  async validate() {
    return null;
  },
  async revoke() {
    return null;
  },
  async list() {
    return [];
  },
  async update() {
    return null;
  },
};

const stubPrService: PullRequestServiceLike = {
  async list() {
    return { prs: [], total: 0, limit: 50 };
  },
  async listCiResults() {
    return [];
  },
  async get() {
    throw new NotFoundError("task not found");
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
  async lookupBlockedPrNumbers() {
    return new Set();
  },
  async stampOrigin() {
    return {} as never;
  },
  async census() {
    return [];
  },
  async getCensusCursor() {
    return null;
  },
};

const stubSessionService: SessionServiceLike = {
  async list() {
    return { sessions: [], total: 0, limit: 50 };
  },
  async get() {
    throw new NotFoundError("task not found");
  },
  async update() {
    throw new Error("not implemented");
  },
  async acquirePlanningLock() {
    throw new Error("not implemented");
  },
  async releasePlanningLock() {
    throw new Error("not implemented");
  },
};

const stubDocumentService: DocumentServiceLike = {
  async create() {
    return {} as never;
  },
  async register() {
    return {} as never;
  },
  async list() {
    return { documents: [], total: 0 };
  },
  async patch() {
    return {} as never;
  },
};

const stubVerificationCheckService: VerificationCheckServiceLike = {
  async record() {
    return {} as never;
  },
  async listForTask() {
    return { checks: [], total: 0 };
  },
  async listForPr() {
    return { checks: [], total: 0 };
  },
  async listByRepoAndCheck() {
    return { checks: [], total: 0 };
  },
  async listSince() {
    return { checks: [], total: 0 };
  },
  async listByQuery() {
    return { checks: [], total: 0 };
  },
  async summary() {
    return { checks: [] };
  },
};

const stubReadinessSnapshotService: ReadinessSnapshotServiceLike = {
  async record() {
    return {} as never;
  },
  async list() {
    return { snapshots: [], total: 0 };
  },
  async latest() {
    return [];
  },
};

const stubCiResultReadService: CiResultReadServiceLike = {
  async list() {
    return { results: [], total: 0, nextCursor: null };
  },
  async summary() {
    return { groups: [] };
  },
};

const stubReviewPassSummaryService: ReviewPassSummaryServiceLike = {
  async summary() {
    return { reviewers: [] };
  },
};

const stubReadinessSummaryService: ReadinessSummaryServiceLike = {
  async summary() {
    return {} as never;
  },
};

const stubCoverageSnapshotService: CoverageSnapshotServiceLike = {
  async record() {
    return {} as never;
  },
  async list() {
    return { snapshots: [], total: 0 };
  },
  async latest() {
    return [];
  },
};

const stubReviewFindingReadService: ReviewFindingReadServiceLike = {
  async list() {
    return { findings: [], total: 0, nextCursor: null };
  },
};

const stubReviewFindingSummaryService: ReviewFindingSummaryServiceLike = {
  async summary(_scope, filter) {
    return {
      groupBy: filter.groupBy,
      bucket: filter.bucket ?? null,
      groups: [],
      total: 0,
    };
  },
};

const stubBlockedSummaryService: BlockedSummaryServiceLike = {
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

const stubAdherenceFactReadService: AdherenceFactReadServiceLike = {
  async list() {
    return { phase: "tasks", tasks: [], prs: [], nextCursor: null };
  },
};

const stubGateEventReadService: GateEventReadServiceLike = {
  async list() {
    return { events: [], nextCursor: null };
  },
};

const stubBlockEpisodeService: BlockEpisodeReadServiceLike = {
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

const stubEditedAfterPlanningService: EditedAfterPlanningServiceLike = {
  async summary() {
    return { editedAfterPlanning: 0 };
  },
};

const stubRepoCronRunService: RepoCronRunServiceLike = {
  async record() {
    return {} as never;
  },
  async list() {
    return { runs: [], total: 0 };
  },
  async latest() {
    return null;
  },
  async latestByRepo() {
    return [];
  },
};

const stubPatrolFindingService: PatrolFindingServiceLike = {
  async upsertBatch() {
    return [];
  },
  async list() {
    return { findings: [], total: 0 };
  },
};

const stubSystemCronService: SystemCronServiceLike = {
  assertCanWrite() {},
  async list() {
    return [];
  },
  async create() {
    return {} as never;
  },
  async update() {
    return {} as never;
  },
  async setEnabled() {
    return {} as never;
  },
  async delete() {},
  async fire() {
    return {} as never;
  },
  async lastTrigger() {
    return { scheduledFor: null };
  },
  async recentTriggers() {
    return { triggers: [] };
  },
};

// ─── Spec assembly ────────────────────────────────────────────────────────────

function prefixPaths(
  paths: Record<string, Record<string, unknown>>,
  prefix: string,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const [path, def] of Object.entries(paths)) {
    const prefixed = (path === "/" ? prefix : `${prefix}${path}`).replace(
      /:([\w]+)/g,
      "{$1}",
    );
    result[prefixed] = def as Record<string, unknown>;
  }
  return result;
}

/** Build the OpenAPI 3.1 spec document in memory. */
export function buildTaskStoreSpec(): Record<string, unknown> {
  const tasksApp = createTasksRoutes(stubTaskService);
  const tokensApp = createTokensRoutes(stubTokenService);
  const whoamiApp = createWhoamiRoutes();
  const prsApp = createPrsRoutes(stubPrService);
  const sessionsApp = createSessionsRoutes(stubSessionService);
  const documentsApp = createDocumentsRoutes(stubDocumentService);
  const verificationChecksApp = createVerificationChecksRoutes(
    stubVerificationCheckService,
  );
  const coverageSnapshotsApp = createCoverageSnapshotsRoutes(
    stubCoverageSnapshotService,
  );
  const blockEpisodesApp = createBlockEpisodesRoutes(stubBlockEpisodeService);
  const taskSummariesApp = createTaskSummariesRoutes(
    stubEditedAfterPlanningService,
  );
  const readinessSnapshotsApp = createReadinessSnapshotsRoutes(
    stubReadinessSnapshotService,
  );
  const readinessCatalogueApp = createReadinessCatalogueRoutes();
  const readinessSummaryApp = createReadinessSummaryRoutes(
    stubReadinessSummaryService,
  );
  const ciResultReadApp = createCiResultReadRoutes(stubCiResultReadService);
  const reviewFindingsApp = createReviewFindingsRoutes(
    stubReviewFindingReadService,
    stubReviewFindingSummaryService,
  );
  const advisorySiblingFindingsApp = createAdvisorySiblingFindingsRoutes({
    async list() {
      return { findings: [], total: 0, nextCursor: null };
    },
  });
  const reviewPassSiblingUsageApp = createReviewPassSiblingUsageRoutes({
    async list() {
      return { rows: [], nextCursor: null };
    },
  });
  const gateEventsApp = createGateEventsRoutes(stubGateEventReadService);
  const blockedSummaryApp = createBlockedSummaryRoutes(
    stubBlockedSummaryService,
  );
  const adherenceFactsApp = createAdherenceFactsRoutes(
    stubAdherenceFactReadService,
  );
  const reviewPassSummaryApp = createReviewPassSummaryRoutes(
    stubReviewPassSummaryService,
  );
  const cronRunsApp = createCronRunsRoutes(stubRepoCronRunService);
  const patrolFindingsApp = createPatrolFindingsRoutes(
    stubPatrolFindingService,
  );
  const systemCronsApp = createSystemCronsRoutes(stubSystemCronService);

  const innerDocInfo = {
    openapi: "3.1.0" as const,
    info: { title: "internal", version: "0.1.0" },
  } as const;

  const tasksSpec = tasksApp.getOpenAPI31Document(innerDocInfo);
  const tokensSpec = tokensApp.getOpenAPI31Document(innerDocInfo);
  const whoamiSpec = whoamiApp.getOpenAPI31Document(innerDocInfo);
  const prsSpec = prsApp.getOpenAPI31Document(innerDocInfo);
  const sessionsSpec = sessionsApp.getOpenAPI31Document(innerDocInfo);
  const documentsSpec = documentsApp.getOpenAPI31Document(innerDocInfo);
  const verificationChecksSpec =
    verificationChecksApp.getOpenAPI31Document(innerDocInfo);
  const coverageSnapshotsSpec =
    coverageSnapshotsApp.getOpenAPI31Document(innerDocInfo);
  const blockEpisodesSpec = blockEpisodesApp.getOpenAPI31Document(innerDocInfo);
  const taskSummariesSpec = taskSummariesApp.getOpenAPI31Document(innerDocInfo);
  const readinessSnapshotsSpec =
    readinessSnapshotsApp.getOpenAPI31Document(innerDocInfo);
  const readinessCatalogueSpec =
    readinessCatalogueApp.getOpenAPI31Document(innerDocInfo);
  const readinessSummarySpec =
    readinessSummaryApp.getOpenAPI31Document(innerDocInfo);
  const ciResultReadSpec = ciResultReadApp.getOpenAPI31Document(innerDocInfo);
  const gateEventsSpec = gateEventsApp.getOpenAPI31Document(innerDocInfo);
  const blockedSummarySpec =
    blockedSummaryApp.getOpenAPI31Document(innerDocInfo);
  const adherenceFactsSpec =
    adherenceFactsApp.getOpenAPI31Document(innerDocInfo);
  const reviewFindingsSpec =
    reviewFindingsApp.getOpenAPI31Document(innerDocInfo);
  const advisorySiblingFindingsSpec =
    advisorySiblingFindingsApp.getOpenAPI31Document(innerDocInfo);
  const reviewPassSiblingUsageSpec =
    reviewPassSiblingUsageApp.getOpenAPI31Document(innerDocInfo);
  const reviewPassSummarySpec =
    reviewPassSummaryApp.getOpenAPI31Document(innerDocInfo);
  const cronRunsSpec = cronRunsApp.getOpenAPI31Document(innerDocInfo);
  const patrolFindingsSpec =
    patrolFindingsApp.getOpenAPI31Document(innerDocInfo);
  const systemCronsSpec = systemCronsApp.getOpenAPI31Document(innerDocInfo);

  const mergedPaths: Record<string, Record<string, unknown>> = {
    ...prefixPaths(
      (tasksSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/tasks",
    ),
    ...prefixPaths(
      (tokensSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/tokens",
    ),
    ...prefixPaths(
      (whoamiSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/whoami",
    ),
    ...prefixPaths(
      (prsSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/prs",
    ),
    ...prefixPaths(
      (sessionsSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/sessions",
    ),
    ...prefixPaths(
      (documentsSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/documents",
    ),
    ...prefixPaths(
      (verificationChecksSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/verification-checks",
    ),
    ...prefixPaths(
      (coverageSnapshotsSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/coverage-snapshots",
    ),
    ...prefixPaths(
      (blockEpisodesSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/block-episodes",
    ),
    ...prefixPaths(
      (taskSummariesSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/task-summaries",
    ),
    ...prefixPaths(
      (readinessSnapshotsSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/readiness-snapshots",
    ),
    ...prefixPaths(
      (readinessSummarySpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/readiness",
    ),
    ...prefixPaths(
      (readinessCatalogueSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/readiness",
    ),
    ...prefixPaths(
      (ciResultReadSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/ci-results",
    ),
    ...prefixPaths(
      (reviewFindingsSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/review-findings",
    ),
    ...prefixPaths(
      (advisorySiblingFindingsSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/review-findings/advisory-siblings",
    ),
    ...prefixPaths(
      (reviewPassSiblingUsageSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/review-passes/sibling-usage",
    ),
    ...prefixPaths(
      (gateEventsSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/gate-events",
    ),
    ...prefixPaths(
      (blockedSummarySpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/blocked-summary",
    ),
    ...prefixPaths(
      (adherenceFactsSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/adherence-facts",
    ),
    ...prefixPaths(
      (reviewPassSummarySpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/review-passes",
    ),
    ...prefixPaths(
      (cronRunsSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/cron-runs",
    ),
    ...prefixPaths(
      (patrolFindingsSpec.paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      "/patrol-findings",
    ),
    ...prefixPaths(
      (systemCronsSpec.paths ?? {}) as Record<string, Record<string, unknown>>,
      "/system-crons",
    ),
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Shipwright Task Store API",
      version: "0.1.0",
      description:
        "REST API for the Shipwright task-store service — task queue management, PR tracking, and scoped token administration.",
    },
    servers: [{ url: "http://localhost:3002", description: "Local dev" }],
    paths: mergedPaths,
    components: {
      schemas: {
        ...(tasksSpec.components?.schemas ?? {}),
        ...(tokensSpec.components?.schemas ?? {}),
        ...(whoamiSpec.components?.schemas ?? {}),
        ...(prsSpec.components?.schemas ?? {}),
        ...(sessionsSpec.components?.schemas ?? {}),
        ...(documentsSpec.components?.schemas ?? {}),
        ...(verificationChecksSpec.components?.schemas ?? {}),
        ...(coverageSnapshotsSpec.components?.schemas ?? {}),
        ...(blockEpisodesSpec.components?.schemas ?? {}),
        ...(taskSummariesSpec.components?.schemas ?? {}),
        ...(readinessSnapshotsSpec.components?.schemas ?? {}),
        ...(readinessSummarySpec.components?.schemas ?? {}),
        ...(readinessCatalogueSpec.components?.schemas ?? {}),
        ...(ciResultReadSpec.components?.schemas ?? {}),
        ...(reviewFindingsSpec.components?.schemas ?? {}),
        ...(advisorySiblingFindingsSpec.components?.schemas ?? {}),
        ...(reviewPassSiblingUsageSpec.components?.schemas ?? {}),
        ...(gateEventsSpec.components?.schemas ?? {}),
        ...(adherenceFactsSpec.components?.schemas ?? {}),
        ...(blockedSummarySpec.components?.schemas ?? {}),
        ...(reviewPassSummarySpec.components?.schemas ?? {}),
        ...(cronRunsSpec.components?.schemas ?? {}),
        ...(patrolFindingsSpec.components?.schemas ?? {}),
        ...(systemCronsSpec.components?.schemas ?? {}),
      },
    },
  };
}

/** Write the spec to task-store/openapi.json. */
export function generateTaskStoreSpec(outPath?: string): void {
  const spec = buildTaskStoreSpec();
  const resolvedOutPath =
    outPath ?? resolve(import.meta.dir, "../openapi.json");
  writeFileSync(resolvedOutPath, `${JSON.stringify(spec, null, 2)}\n`);
  console.log(`Written to ${resolvedOutPath}`);
}
