/**
 * task-store/src/main.ts
 *
 * HTTP entry point for the Shipwright task-store service.
 *
 * Boot sequence:
 *   1. Run `prisma migrate deploy` as an idempotent preflight.
 *   2. Construct PrismaClient + TaskService + TaskTokenService.
 *   3. Compose the Hono app and serve it via Bun.serve.
 *
 * DB: DATABASE_URL_SHIPWRIGHT_TASK_STORE (dedicated database — never shared).
 */

import { join } from "node:path";
import { registerGracefulShutdown } from "@app-vitals/agent-lib/graceful-shutdown";
import { initSentry } from "@app-vitals/agent-lib/sentry";
import * as Sentry from "@sentry/bun";
import { resolveAccountLookupFromEnv } from "./account-lookup.ts";
import { AdherenceFactReadService } from "./adherence-fact-read-service.ts";
import { AdvisorySiblingFindingReadService } from "./advisory-sibling-finding-read-service.ts";
import { createTaskStoreApp } from "./app.ts";
import { createScopeResolver } from "./auth.ts";
import {
  BLOCK_REASON_REQUIRED_ENV,
  resolveBlockReasonRequired,
} from "./block-episode.ts";
import { createBlockEpisodeRecorder } from "./block-episode-recorder.ts";
import { BlockEpisodeService } from "./block-episode-service.ts";
import { CachedBlockedSummaryService } from "./blocked-summary-cache.ts";
import { BlockedSummaryService } from "./blocked-summary-service.ts";
import { CiResultReadService } from "./ci-result-read-service.ts";
import { checkClaimTtlBuffer } from "./claim-ttl-buffer-check.ts";
import { CoverageSnapshotService } from "./coverage-snapshot-service.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { DocumentService } from "./document-service.ts";
import { EditedAfterPlanningService } from "./edited-after-planning-service.ts";
import { GateEventReadService } from "./gate-event-read-service.ts";
import { createPrincipalLookup } from "./owner-sync.ts";
import { PatrolFindingService } from "./patrol-finding-service.ts";
import { enableEventLoopLag } from "./event-loop-lag.ts";
import { enablePoolMetrics } from "./pool-metrics.ts";
import {
  createPrismaClientWithPool,
  enablePoolObservability,
} from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { ReadinessSnapshotService } from "./readiness-snapshot-service.ts";
import { ReadinessSummaryService } from "./readiness-summary-service.ts";
import { RepoCronRunService } from "./repo-cron-run-service.ts";
import { ReviewFindingReadService } from "./review-finding-read-service.ts";
import { ReviewFindingSummaryService } from "./review-finding-summary-service.ts";
import { ReviewPassService } from "./review-pass-service.ts";
import { ReviewPassSiblingUsageReadService } from "./review-pass-sibling-usage-read-service.ts";
import { ReviewPassSummaryService } from "./review-pass-summary-service.ts";
import { SessionPlanService } from "./session-plan-service.ts";
import { SessionRetentionReaper } from "./session-retention-reaper.ts";
import { SessionService } from "./session-service.ts";
import { StaleClaimReaper } from "./stale-claim-reaper.ts";
import { SystemCronService } from "./system-cron-service.ts";
import { TaskService, WEBHOOK_TX_TIMEOUT_MS } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";
import { VerificationCheckService } from "./verification-check-service.ts";
import { createWebhookDispatcher } from "./webhook-dispatcher.ts";
import { checkWebhookTimeoutBuffer } from "./webhook-timeout-buffer-check.ts";

const DEFAULT_PORT = 3000;
/**
 * Default outbound-webhook request timeout. Deliberately well under
 * `WEBHOOK_TX_TIMEOUT_MS` (task-service.ts, 10000ms), which bounds the
 * transactions the dispatcher now runs inside: the dispatcher's own
 * `AbortSignal` must be the first clock to fire, or Prisma's
 * transaction-timeout error (not an `ApiError`) surfaces as a 500 instead of
 * the documented `WebhookDeliveryError` → 502. `checkWebhookTimeoutBuffer`
 * below warns when an operator-supplied override erodes that headroom.
 */
const DEFAULT_WEBHOOK_TIMEOUT_MS = 3000;

// ─── Readiness check ──────────────────────────────────────────────────────────

/**
 * DB-aware readiness check backing GET /health/ready. Runs a lightweight
 * `SELECT 1` and reports whether Postgres is actually reachable — unlike
 * GET /health (liveness), which stays DB-independent so a transient DB blip
 * never triggers a liveness-driven pod restart. Takes only the `$queryRaw`
 * slice of PrismaClient so it's unit-testable with a mocked/injected client,
 * no real I/O.
 */
export async function checkDbReady(prisma: {
  $queryRaw: (
    query: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<unknown>;
}): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses identical admin and read-only seed values: one hash can back only
 * one token row, so the read-only seed would otherwise land on the writable
 * admin row. Throws so startup fails fast with a clear message.
 */
export function assertDistinctSeedTokens(
  adminSeed: string | undefined,
  readOnlySeed: string | undefined,
): void {
  if (adminSeed && readOnlySeed && adminSeed === readOnlySeed) {
    throw new Error(
      "TASK_STORE_SEED_READONLY_TOKEN must differ from TASK_STORE_SEED_ADMIN_TOKEN",
    );
  }
}

// ─── Migration preflight ──────────────────────────────────────────────────────

/**
 * Runs `prisma migrate deploy` as a boot preflight. Idempotent — safe on every
 * startup. Throws on migration failure so a broken schema fails fast rather than
 * serving against an unmigrated database.
 */
async function runMigrations(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE;
  if (!databaseUrl) {
    console.warn(
      "[task-store] DATABASE_URL_SHIPWRIGHT_TASK_STORE not set — skipping prisma migrate deploy",
    );
    return;
  }

  console.log("[task-store] running prisma migrate deploy...");

  const proc = Bun.spawn(
    ["bunx", "prisma", "migrate", "deploy", "--schema=prisma/schema.prisma"],
    {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, DATABASE_URL_SHIPWRIGHT_TASK_STORE: databaseUrl },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  await proc.exited;

  if (proc.exitCode !== 0) {
    console.error("[task-store] prisma migrate deploy failed:");
    console.error(stderr);
    throw new Error(`prisma migrate deploy exited with code ${proc.exitCode}`);
  }

  if (stdout.trim()) console.log("[task-store]", stdout.trim());
  console.log("[task-store] migrations complete");
}

// ─── Server entry ─────────────────────────────────────────────────────────────

async function startServer(): Promise<void> {
  // Initializes Sentry (no-op when SENTRY_DSN is unset) so that startup
  // failures below (e.g. a failed migration) are captured too. When
  // SENTRY_DSN is set, `createTaskStoreApp` mounts `@sentry/hono`'s `sentry()`
  // middleware, which performs its own equivalent `Sentry.init` call using
  // the same options (see `buildSentryInitOptions`) — Sentry's own guidance
  // is that the Hono middleware should be the sole init site, but initializing
  // here first means boot-time errors before the app exists are still
  // reported, and re-initializing with identical options in app.ts is a safe
  // no-op (same client config, no drift).
  initSentry({ service: "task-store" });
  // Tags are not copied onto logs, so log queries by service need the attribute.
  Sentry.getGlobalScope().setAttribute("service", "task-store");

  const port = Number(process.env.PORT ?? DEFAULT_PORT);

  console.log(`[task-store] starting service on port ${port}`);

  await runMigrations();

  // No explicit `connection_limit` override — this uses the `pg` pool's
  // default sizing (max 10). TSW-1.2 wires the outbound webhookDispatcher
  // call into create/update/claim/complete/fail/release/recordSkip/resetSkip,
  // each already inside a $transaction, so those transactions now hold their
  // pool connection slightly longer (for the dispatcher's HTTP round-trip,
  // bounded by DEFAULT_WEBHOOK_TIMEOUT_MS below, with the whole transaction
  // hard-capped by WEBHOOK_TX_TIMEOUT_MS) before releasing it. The default
  // pool size is believed to have headroom for current expected
  // concurrent-transaction volume across the agent fleet; revisit (explicit
  // `connection_limit` in the URL) if fleet size grows significantly and pool
  // exhaustion becomes observable.
  //
  // Prisma 7 requires a driver adapter — see prisma-client.ts for the
  // PrismaPg/pg.Pool wiring and its explicit connect timeout.
  const databaseUrl = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE;
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL_SHIPWRIGHT_TASK_STORE is not set — the Prisma 7 driver adapter needs an explicit connection string",
    );
  }
  const { prisma, pool } = createPrismaClientWithPool(databaseUrl);
  // Observability only (Sentry VITALS-OS-5T): logs long connection holds and
  // waiting clients; stopped on graceful shutdown below.
  const stopPoolObservability = enablePoolObservability(pool);
  // No-op unless Sentry is configured; also feeds the pg_pool error context.
  const poolMetrics = enablePoolMetrics(
    pool,
    process.env.SENTRY_DSN ? Sentry : undefined,
  );

  // No-op unless Sentry is configured; distinguishes a blocked event loop
  // from slow SQL when pool acquires stall.
  const eventLoopLag = enableEventLoopLag(
    process.env.SENTRY_DSN ? Sentry : undefined,
  );

  // Build the outbound event dispatcher when a webhook URL is configured.
  // createWebhookDispatcher itself returns a no-op when the URL is unset, so
  // this can be constructed unconditionally and passed straight into
  // TaskService — no branching on config presence at any call site.
  const webhookUrl = process.env.SHIPWRIGHT_TASK_STORE_WEBHOOK_URL;
  const webhookToken = process.env.SHIPWRIGHT_TASK_STORE_WEBHOOK_TOKEN;
  // Distinct from the bearer token on purpose — the HMAC key must not be a
  // value the receiver already sees in the Authorization header, or the
  // signature verifies nothing the bearer check didn't already.
  const webhookSigningSecret =
    process.env.SHIPWRIGHT_TASK_STORE_WEBHOOK_SIGNING_SECRET;
  const webhookTimeoutMs = Number(
    process.env.SHIPWRIGHT_TASK_STORE_WEBHOOK_TIMEOUT_MS ??
      DEFAULT_WEBHOOK_TIMEOUT_MS,
  );
  const webhookDispatcher = createWebhookDispatcher(
    webhookUrl,
    webhookToken,
    webhookSigningSecret,
    webhookTimeoutMs,
  );

  if (webhookUrl) {
    console.log(`[task-store] webhook dispatcher configured (${webhookUrl})`);
    // The dispatcher now fires from inside the task lifecycle transactions
    // (TSW-1.2), so its timeout must stay comfortably under the transaction
    // timeout or Prisma's clock wins the race and a slow receiver 500s
    // instead of 502ing. Only meaningful when a webhook URL is set — the
    // dispatcher is a no-op otherwise.
    const webhookTimeoutWarning = checkWebhookTimeoutBuffer(
      webhookTimeoutMs,
      WEBHOOK_TX_TIMEOUT_MS,
    );
    if (webhookTimeoutWarning) {
      console.warn(webhookTimeoutWarning);
    }
    if (!webhookSigningSecret) {
      console.log(
        "[task-store] webhook request signing disabled (SHIPWRIGHT_TASK_STORE_WEBHOOK_SIGNING_SECRET not set)",
      );
    } else if (webhookSigningSecret === webhookToken) {
      console.warn(
        "[task-store] SHIPWRIGHT_TASK_STORE_WEBHOOK_SIGNING_SECRET matches SHIPWRIGHT_TASK_STORE_WEBHOOK_TOKEN — the signature adds no verification beyond the bearer token; use a separate value",
      );
    }
  } else {
    console.log(
      "[task-store] webhook dispatcher disabled (SHIPWRIGHT_TASK_STORE_WEBHOOK_URL not set)",
    );
  }

  // ACM-8.1: owner email -> principal lookup (same admin URL/key as the scope resolver).
  const principalLookupUrl = process.env.SHIPWRIGHT_TASK_STORE_AGENTS_URL;
  const principalLookupKey = process.env.SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY;
  const principalLookup =
    principalLookupUrl && principalLookupKey
      ? createPrincipalLookup(principalLookupUrl, principalLookupKey)
      : undefined;

  // Pipeline-friction 1.3: block episodes, recorded after each update commits.
  // block-reasons 5.1: `off` stores no reasonSource; neither mode refuses a write.
  const episodes = createBlockEpisodeRecorder(
    prisma,
    resolveBlockReasonRequired(process.env[BLOCK_REASON_REQUIRED_ENV]),
  );
  const pullRequestService = new PullRequestService(
    prisma,
    undefined,
    undefined,
    episodes.pr,
  );
  const taskService = new TaskService(
    prisma,
    undefined,
    webhookDispatcher,
    pullRequestService,
    principalLookup,
    episodes.task,
  );
  // Symmetric unblock: POST /prs/:id/unblock also unblocks the PR's linked
  // tasks. Wired after construction because the two services reference each other.
  pullRequestService.setLinkedTaskUnblocker(taskService);
  const tokenService = new TaskTokenService(prisma);
  const sessionService = new SessionService(
    prisma,
    undefined,
    (pairs) => pullRequestService.lookupBlockedPrNumbers(pairs),
    principalLookup,
    (accountId, tasks) =>
      pullRequestService.lookupSessionPrVerdicts(accountId, tasks),
  );
  const verificationCheckService = new VerificationCheckService(prisma);
  const documentService = new DocumentService(prisma, principalLookup);
  const sessionPlanService = new SessionPlanService(
    prisma,
    taskService,
    documentService,
  );
  const coverageSnapshotService = new CoverageSnapshotService(prisma);
  const blockEpisodeService = new BlockEpisodeService(prisma);
  const editedAfterPlanningService = new EditedAfterPlanningService(prisma);
  const readinessSnapshotService = new ReadinessSnapshotService(prisma);
  const reviewPassService = new ReviewPassService(prisma);
  const repoCronRunService = new RepoCronRunService(prisma);
  const patrolFindingService = new PatrolFindingService(prisma);
  // multi-account-3.2: account lookup by repo for admin-created work (same
  // admin URL and key as the scope resolver). account-consistency-5.3/7.1:
  // without the admin URL/key, a standalone store uses
  // SHIPWRIGHT_TASK_STORE_ACCOUNT_ID; with neither, admin-token writes must
  // pass ?accountId= (422 otherwise) and agent tokens have no access.
  const accountConfig = resolveAccountLookupFromEnv(process.env);
  const accountLookup = accountConfig.lookup;
  if (accountConfig.mode === "standalone") {
    console.log(
      `[task-store] standalone account configured (${accountConfig.accountId})`,
    );
  }

  const systemCronService = new SystemCronService(
    prisma,
    undefined,
    webhookDispatcher,
    accountConfig.accountId ?? DEFAULT_ACCOUNT_ID,
  );

  const ciResultReadService = new CiResultReadService(prisma);
  const reviewFindingReadService = new ReviewFindingReadService(prisma);
  const reviewFindingSummaryService = new ReviewFindingSummaryService(prisma);
  const advisorySiblingFindingReadService =
    new AdvisorySiblingFindingReadService(prisma);
  const reviewPassSiblingUsageReadService =
    new ReviewPassSiblingUsageReadService(prisma);
  const gateEventReadService = new GateEventReadService(prisma);
  const adherenceFactReadService = new AdherenceFactReadService(prisma);
  const blockedSummaryService = new CachedBlockedSummaryService(
    new BlockedSummaryService(prisma, taskService, pullRequestService),
  );
  const reviewPassSummaryService = new ReviewPassSummaryService(prisma);

  const readinessSummaryService = new ReadinessSummaryService(
    prisma,
    systemCronService,
  );

  // SCPA-1.3: built-in system crons are resolved from code per account on
  // every read; nothing is seeded at boot.

  const seedToken = process.env.TASK_STORE_SEED_ADMIN_TOKEN;
  const readOnlySeedToken = process.env.TASK_STORE_SEED_READONLY_TOKEN;
  assertDistinctSeedTokens(seedToken, readOnlySeedToken);
  if (seedToken) {
    const revoked = await tokenService.seed(seedToken);
    console.log(
      `[task-store] admin seed token upserted; revoked ${revoked} stale seed token(s)`,
    );
  }

  if (readOnlySeedToken) {
    const revoked = await tokenService.seedReadOnly(readOnlySeedToken);
    console.log(
      `[task-store] read-only seed token upserted; revoked ${revoked} stale read-only seed token(s)`,
    );
  }

  // Build scope resolver when agents service URL is configured.
  const agentsServiceUrl = process.env.SHIPWRIGHT_TASK_STORE_AGENTS_URL;
  const agentsServiceApiKey = process.env.SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY;
  const scopeResolver =
    agentsServiceUrl && agentsServiceApiKey
      ? createScopeResolver(agentsServiceUrl, agentsServiceApiKey)
      : undefined;
  if (scopeResolver) {
    console.log(`[task-store] scope resolver configured (${agentsServiceUrl})`);
  } else {
    console.log(
      "[task-store] scope resolver disabled (SHIPWRIGHT_TASK_STORE_AGENTS_URL not set)",
    );
  }

  // Reassigned below, after Bun.serve() + registerGracefulShutdown() run —
  // the checkDbReady closure below only calls this at request time (well
  // after startServer() finishes its synchronous setup), so it always sees
  // the real graceful-shutdown flag once one exists.
  let isShuttingDown = (): boolean => false;

  const app = createTaskStoreApp({
    taskService,
    tokenService,
    pullRequestService,
    reviewPassService,
    sessionService,
    sessionPlanService,
    verificationCheckService,
    documentService,
    coverageSnapshotService,
    blockEpisodeService,
    editedAfterPlanningService,
    readinessSnapshotService,
    readinessSummaryService,
    ciResultReadService,
    reviewFindingReadService,
    reviewFindingSummaryService,
    advisorySiblingFindingReadService,
    reviewPassSiblingUsageReadService,
    gateEventReadService,
    adherenceFactReadService,
    blockedSummaryService,
    reviewPassSummaryService,
    repoCronRunService,
    patrolFindingService,
    systemCronService,
    scopeResolver,
    accountLookup,
    // Agent tokens fall back to the standalone account only when no scope
    // resolver is configured (auth.ts); otherwise they have no access.
    standaloneAccountId: accountConfig.accountId,
    sentryClient: process.env.SENTRY_DSN ? Sentry : undefined,
    pool,
    poolMetrics,
    // Once a shutdown signal has been received, fail readiness immediately
    // (no DB round-trip) so Kubernetes pulls this pod from Service endpoints
    // as early as possible — see @app-vitals/agent-lib/graceful-shutdown.
    checkDbReady: () =>
      isShuttingDown() ? Promise.resolve(false) : checkDbReady(prisma),
  });

  // taskService carries the episodes.task after-commit hook, so reaped tasks
  // still feed block-episode recording.
  const reaper = new StaleClaimReaper(taskService, pullRequestService);

  // Opt-in sanity check: task-store and the agent are separate deployables
  // with independent env surfaces, so task-store can't read the agent's
  // SHIPWRIGHT_CLAUDE_TIMEOUT_MS directly. If an operator also sets it here
  // (a second copy of the same value, not new cross-service coupling), warn
  // when the resolved claim TTL doesn't leave enough headroom over it. In an
  // N:1 fleet (many agents sharing one task-store), use the MAX
  // SHIPWRIGHT_CLAUDE_TIMEOUT_MS across all agents, not any single agent's
  // value.
  const rawClaudeTimeoutMs = process.env.SHIPWRIGHT_CLAUDE_TIMEOUT_MS;
  const parsedClaudeTimeoutMs = rawClaudeTimeoutMs
    ? Number(rawClaudeTimeoutMs)
    : undefined;
  const claudeTimeoutMs = Number.isFinite(parsedClaudeTimeoutMs)
    ? parsedClaudeTimeoutMs
    : undefined;
  const ttlBufferWarning = checkClaimTtlBuffer(reaper.ttlMs, claudeTimeoutMs);
  if (ttlBufferWarning) {
    console.warn(ttlBufferWarning);
  }

  setInterval(() => {
    reaper.reap().catch((err) => {
      console.error("[stale-claim-reaper] reap error:", err);
    });
  }, 60_000);
  console.log("[task-store] stale-claim reaper started (interval: 60s)");

  // Reuses the single `sessionService` constructed above (which also backs the
  // app's blocked-PR lookup) rather than building a second instance — one
  // SessionService per process, shared by the HTTP surface and this sweep.
  const sessionRetentionReaper = new SessionRetentionReaper(sessionService);

  if (sessionRetentionReaper.archiveAfterDays === 0) {
    console.log(
      "[task-store] session-retention reaper disabled (SHIPWRIGHT_TASK_STORE_SESSION_ARCHIVE_AFTER_DAYS=0)",
    );
  } else {
    setInterval(() => {
      sessionRetentionReaper.sweep().catch((err) => {
        console.error("[session-retention-reaper] sweep error:", err);
      });
    }, 3_600_000);
    console.log("[task-store] session-retention reaper started (interval: 1h)");
  }

  const server = Bun.serve({ port, fetch: app.fetch });

  const shutdown = registerGracefulShutdown({
    server,
    cleanup: [
      async () => {
        poolMetrics.stop();
        eventLoopLag.stop();
        stopPoolObservability();
      },
      () => prisma.$disconnect(),
    ],
    serviceName: "task-store",
  });
  isShuttingDown = shutdown.isShuttingDown;

  console.log(`[task-store] listening on http://localhost:${server.port}`);
}

// Run directly when invoked as main entry
if (import.meta.main) {
  startServer().catch((err) => {
    console.error("[task-store] fatal startup error:", err);
    process.exit(1);
  });
}
