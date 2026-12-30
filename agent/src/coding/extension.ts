/**
 * agent/src/coding/extension.ts
 *
 * The coding agent's AgentExtension: PR-policy refs, the periodic PR/task
 * reconcilers, the shipwright-loop cron classification, and the lazily-built
 * loop orchestrator. Everything coding-specific that index.ts used to wire
 * inline lives behind this one factory.
 */

import type { AgentConfigResponse } from "@app-vitals/agent-admin";
import type {
  AgentExtension,
  AgentExtensionContext,
  PeriodicPass,
} from "@app-vitals/agent-runtime/agent-extension";
import { agentReposRef } from "@app-vitals/agent-runtime/agent-repos-ref";
import type {
  EarlySessionIdCallback,
  ProgressCallback,
} from "@app-vitals/agent-runtime/claude";
import { cleanupMergedWorktreesRef } from "@app-vitals/agent-runtime/cleanup-merged-worktrees-ref";
import { NoopCronRunReporter } from "@app-vitals/agent-runtime/cron-run-reporter";
import {
  ghGraphql,
  ghJson,
  ghRun,
  ownerOfRepo,
} from "@app-vitals/agent-runtime/gh-helpers";
import { allowSelfReviewRef } from "./allow-self-review-ref.ts";
import { createAgentConfigFetcher } from "./dispatch-gate-recorder.ts";
import {
  createGraphqlResetLookup,
  createLoginProbe,
  type LoopTickResult,
  type RateLimitMetricsClient,
  withGhAuthGuard,
} from "./gh-auth-guard.ts";
import {
  type CronJobLike,
  classifyCronJobsForScheduling,
} from "./loop-cron-classifier.ts";
import { createJobsRef } from "./loop-jobs-ref.ts";
import { createLoopOrchestratorGetter } from "./loop-orchestrator.ts";
import { loopTickOffsetMs } from "./loop-tick-offset.ts";
import {
  patchAuthorAllowlistRef,
  resolvePatchAuthorAllowlist,
} from "./patch-author-allowlist-ref.ts";
import {
  buildProductionDeps as buildPrCensusDeps,
  runPrCensus,
} from "./pr-census.ts";
import {
  buildProductionDeps as buildPrCronLabelsDeps,
  runPrCronLabels,
} from "./pr-cron-labels.ts";
import {
  buildProductionDeps as buildPrStateReconcilerDeps,
  buildReviewStateProductionDeps as buildReviewStateReconcilerDeps,
  reconcilePrState,
  reconcileReviewState,
} from "./pr-state-reconciler.ts";
import {
  resolveReviewAuthorAllowlist,
  reviewAuthorAllowlistRef,
} from "./review-author-allowlist-ref.ts";
import {
  buildReviewFileRetentionDeps,
  sweepReviewFiles,
} from "./review-file-retention-sweep.ts";
import { reviewOnRequestRef } from "./review-on-request-ref.ts";
import { reviewRetentionDaysRef } from "./review-retention-days-ref.ts";
import {
  buildProductionDeps as buildStartupClaimReleaseDeps,
  releaseStartupClaims,
  runOnceBounded,
} from "./startup-claim-release.ts";
import {
  HttpWorkQueueReporter,
  NoopWorkQueueReporter,
} from "./work-queue-reporter.ts";
import {
  buildWorktreeFinishedPrCleanupDeps,
  cleanupFinishedPrWorktrees,
} from "./worktree-finished-pr-cleanup.ts";

/** Upper bound on how long the first dispatch waits for the start-up claim release. */
const STARTUP_CLAIM_RELEASE_TIMEOUT_MS = 20_000;

export function createCodingExtension(
  ctx: AgentExtensionContext,
  /** Test seam: swap the loop orchestrator factory; defaults to production. */
  seams: {
    createOrchestrator?: Parameters<
      typeof createLoopOrchestratorGetter
    >[0]["createOrchestrator"];
    /** Test seam: override the GitHub guard deps (clock, jitter, reset lookup, login probe). */
    ghGuard?: Partial<Parameters<typeof withGhAuthGuard>[1]>;
    /** Test seam: the `gh` call behind the guard's login probe and reset lookup. */
    ghJson?: typeof ghJson;
    /** Test seam: override the per-agent tick start offset (ms) and the sleep used to wait it. */
    tickOffset?: { offsetMs?: number; sleep?: (ms: number) => Promise<void> };
  } = {},
): AgentExtension<AgentConfigResponse> {
  const { config, runner, sessions, cronRunReporter, contextStamp } = ctx;

  // Process start, taken before any dispatch can claim anything: a claim this
  // agent holds from before it is an orphan of a replaced pod.
  const startedAtMs = Date.now();
  const agentId = config.shipwright.agentId;
  // Computed once: stable per agent, 0 when the id is missing.
  const tickOffsetMs = seams.tickOffset?.offsetMs ?? loopTickOffsetMs(agentId);
  const sleep =
    seams.tickOffset?.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const releaseStartupClaimsOnce = runOnceBounded(async (signal) => {
    if (!agentId) return;
    await releaseStartupClaims(
      buildStartupClaimReleaseDeps({
        agentId,
        startedAtMs,
        getScopedRepos: agentReposRef.get,
      }),
      signal,
    );
  }, STARTUP_CLAIM_RELEASE_TIMEOUT_MS);

  const workQueueReporter =
    config.shipwright.apiUrl &&
    config.shipwright.apiKey &&
    config.shipwright.agentId
      ? new HttpWorkQueueReporter({
          apiUrl: config.shipwright.apiUrl,
          agentId: config.shipwright.agentId,
          apiKey: config.shipwright.apiKey,
        })
      : new NoopWorkQueueReporter();

  // ─── Periodic passes ────────────────────────────────────────────────────────
  // Crash backstops and self-heal sweeps; each builds its deps lazily on first
  // tick so a not-yet-ready workspace/GH auth at boot can't crash startup.
  // See pr-state-reconciler.ts, pr-census.ts and pr-cron-labels.ts
  // for the per-pass rationale.
  let reconcilerDeps: ReturnType<typeof buildPrStateReconcilerDeps> | undefined;
  let reviewStateReconcilerDeps:
    | ReturnType<typeof buildReviewStateReconcilerDeps>
    | undefined;
  let prCensusDeps: ReturnType<typeof buildPrCensusDeps> | undefined;
  let prCronLabelsDeps: ReturnType<typeof buildPrCronLabelsDeps> | undefined;
  let worktreeCleanupDeps:
    | ReturnType<typeof buildWorktreeFinishedPrCleanupDeps>
    | undefined;

  let reviewRetentionDeps:
    | ReturnType<typeof buildReviewFileRetentionDeps>
    | undefined;

  const periodicPasses: PeriodicPass[] = [
    {
      name: "pr-state",
      logPrefix: "[pr-state-reconciler]",
      run: async () => {
        reconcilerDeps ??= buildPrStateReconcilerDeps({
          ghJson,
          getScopedRepos: agentReposRef.get,
        });
        await reconcilePrState(reconcilerDeps);
      },
    },
    {
      name: "review-state",
      logPrefix: "[pr-state-reconciler:review]",
      run: async () => {
        reviewStateReconcilerDeps ??= buildReviewStateReconcilerDeps({
          ghGraphql,
          getScopedRepos: agentReposRef.get,
        });
        await reconcileReviewState(reviewStateReconcilerDeps);
      },
    },
    {
      name: "pr-census",
      logPrefix: "[pr-census]",
      run: async () => {
        prCensusDeps ??= buildPrCensusDeps({
          ghJson,
          getScopedRepos: agentReposRef.get,
        });
        await runPrCensus(prCensusDeps);
      },
    },
    {
      name: "pr-cron-labels",
      logPrefix: "[pr-cron-labels]",
      run: async () => {
        prCronLabelsDeps ??= buildPrCronLabelsDeps({
          ghJson,
          ghRun,
          getScopedRepos: agentReposRef.get,
        });
        await runPrCronLabels(prCronLabelsDeps);
      },
    },
    {
      name: "worktree-finished-pr-cleanup",
      logPrefix: "[worktree-finished-pr-cleanup]",
      run: async () => {
        worktreeCleanupDeps ??= buildWorktreeFinishedPrCleanupDeps({
          ghJson,
          getScopedRepos: agentReposRef.get,
        });
        await cleanupFinishedPrWorktrees(worktreeCleanupDeps);
      },
    },
    {
      name: "review-file-retention",
      logPrefix: "[review-file-retention]",
      run: async () => {
        reviewRetentionDeps ??= buildReviewFileRetentionDeps();
        await sweepReviewFiles(reviewRetentionDeps);
      },
    },
  ];

  // ─── Loop wiring ────────────────────────────────────────────────────────────
  // Live view of the most recent cron job list: the shipwright-loop job is only
  // scheduled once, so its dispatch must read this at fire-time (see
  // loop-jobs-ref.ts).
  const loopJobsRef = createJobsRef<CronJobLike>();

  // The orchestrator is a single stateful closure (it owns the cross-tick busy
  // flag), so it is constructed once and reused across ticks — built lazily on
  // the first loop dispatch so agents without a shipwright-loop cron never pay
  // its dep wiring cost, and construction errors surface at fire time rather
  // than crashing startup.
  // GitHub problems (rejected login, no login, rate limit) never reach
  // reportCronFailure/Sentry: the guard reports each as a loop-only condition
  // and the runtime pauses and records it (see gh-auth-guard.ts). On a runtime
  // without conditions the guard skips the ticks and records them itself.
  const firstScopedOwner = (): string | undefined => {
    const repo = agentReposRef.get()[0];
    if (!repo) return undefined;
    try {
      return ownerOfRepo(repo);
    } catch {
      return undefined;
    }
  };
  const guardGhJson = seams.ghJson ?? ghJson;
  const lookupGraphqlReset = createGraphqlResetLookup({
    ghJson: guardGhJson,
    getOwner: firstScopedOwner,
  });
  const scopedOwners = (): string[] => [
    ...new Set(
      agentReposRef
        .get()
        .filter((repo) => repo.indexOf("/") > 0)
        .map(ownerOfRepo),
    ),
  ];
  let currentTick: () => Promise<LoopTickResult> = async () => undefined;
  const guardedTick = withGhAuthGuard(() => currentTick(), {
    agentName: config.shipwright.agentId ?? "unknown",
    agentId: config.shipwright.agentId ?? "unknown",
    getRateLimitReset: lookupGraphqlReset,
    getOwner: firstScopedOwner,
    conditions: ctx.conditions,
    probeLogin: createLoginProbe({
      ghJson: guardGhJson,
      getOwners: scopedOwners,
    }),
    cronRunReporter: cronRunReporter ?? undefined,
    sentryClient: ctx.sentryClient as RateLimitMetricsClient | undefined,
    ...seams.ghGuard,
  });
  const guardLoopTick = (
    tick: () => Promise<LoopTickResult>,
    loopCronId: string,
  ) => {
    currentTick = tick;
    return guardedTick(loopCronId);
  };

  const getLoopOrchestrator = createLoopOrchestratorGetter({
    // DTW-1.3/DTR-1.1/CRT-1.3: the orchestrator supplies a stable
    // `dev-task:{taskId}` session key for dev-task dispatches and a
    // per-dispatch nonce `{phase}:{itemId}:{uuid}` key for review/patch/deploy
    // (nothing for plan), plus an onEarlySessionId callback — see
    // loop-orchestrator.ts's sessionKey doc comment.
    runner: (
      message: string,
      onProgress?: ProgressCallback,
      sessionKey?: string,
      onEarlySessionId?: EarlySessionIdCallback,
    ) =>
      runner(
        message,
        sessionKey,
        onProgress,
        undefined,
        undefined,
        onEarlySessionId,
      ),
    cronRunReporter: cronRunReporter ?? new NoopCronRunReporter(),
    workQueueReporter,
    fetchAgentConfig:
      config.shipwright.apiUrl &&
      config.shipwright.apiKey &&
      config.shipwright.agentId
        ? createAgentConfigFetcher({
            apiUrl: config.shipwright.apiUrl,
            agentId: config.shipwright.agentId,
            apiKey: config.shipwright.apiKey,
          })
        : undefined,
    // DTW-1.3/DTR-1.1/CRT-1.3: lets the resume loops drop their session keys —
    // dev-task only once the task reaches a terminal status, review/patch/
    // deploy unconditionally on every exit. Keeps sessions.json from
    // accumulating a permanent entry per finished dispatch.
    clearSessionKey: (key: string) => sessions.clear(key),
    contextStamp,
    sentryClient: ctx.sentryClient,
    createOrchestrator: seams.createOrchestrator,
  });

  return {
    onConfigSync(bundle) {
      // Sync the agent's review-author-allowlist live ref
      reviewAuthorAllowlistRef.set(
        resolveReviewAuthorAllowlist(bundle.reviewAuthorAllowlist),
      );

      // Sync the agent's patch-author-allowlist live ref
      patchAuthorAllowlistRef.set(
        resolvePatchAuthorAllowlist(bundle.patchAuthorAllowlist),
      );

      // Sync the agent's allow-self-review live ref (APM-1.4)
      allowSelfReviewRef.set(bundle.allowSelfReview);

      // Sync the agent's review-on-request live ref (defaults true when omitted)
      reviewOnRequestRef.set(bundle.reviewOnRequest);

      // Sync the agent's cleanup-merged-worktrees live ref (APM-1.6)
      cleanupMergedWorktreesRef.set(bundle.cleanupMergedWorktrees);

      // Sync the review-file retention period (0 disables the sweep)
      reviewRetentionDaysRef.set(bundle.reviewRetentionDays);

      // A changed GitHub login arrives with the config sync (every 60s), and a
      // paused loop has no ticks to notice it. A no-op unless a login problem
      // is open.
      void guardedTick.checkLogin();
    },
    periodicPasses,
    onCronJobs(jobs) {
      loopJobsRef.set(jobs);
    },
    classifyCronJobs: classifyCronJobsForScheduling,
    async dispatchLoop(loopCronId) {
      // Spread agents across the minute so they don't all hit the task-store
      // in the same second. Waits outside the guarded tick, so it never
      // interacts with the GitHub guard.
      if (tickOffsetMs > 0) await sleep(tickOffsetMs);
      // Everything that can touch GitHub or the task-store runs inside the
      // guarded tick, so it shares the guard's error handling.
      await guardLoopTick(async () => {
        // Once per process, bounded and fail-soft: orphaned claims from a
        // replaced pod are freed before the first dispatch can see them.
        await releaseStartupClaimsOnce();
        const orchestrator = await getLoopOrchestrator(loopCronId);
        let skipped = false;
        await orchestrator(loopJobsRef.get(), () => {
          skipped = true;
        });
        return skipped ? "skipped" : undefined;
      }, loopCronId);
    },
  };
}
