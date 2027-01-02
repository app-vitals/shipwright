/**
 * agent/src/coding/loop-orchestrator.unit.test.ts
 *
 * Unit tests for createLoopOrchestrator() — the WL-3.3 busy-guard +
 * drain-until-dry loop handler. Pure orchestration logic over injected deps:
 * a FixedClock, a stub claude runner, four stub WL-2.2 qualification
 * functions, and a recording stub CronRunReporter. No real Claude invocation,
 * no HTTP calls, no global overrides — per the repo's test-isolation contract.
 */

import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ErrorCapturingClient,
  ScopeTagSetter,
} from "@app-vitals/agent-lib/sentry";
import {
  ClaudeRunError,
  type ClaudeRunResult,
  ClaudeTimeoutError,
  type EarlySessionIdCallback,
  type ModelUsage,
  type ProgressCallback,
} from "@app-vitals/agent-runtime/claude";
import { FixedClock } from "@app-vitals/agent-runtime/clock";
import type { RunContextStamp } from "@app-vitals/agent-runtime/context-stamp";
import type {
  CronRunReporter,
  ModelBreakdownEntry,
} from "@app-vitals/agent-runtime/cron-run-reporter";
import type { RunTelemetry } from "@app-vitals/agent-runtime/run-telemetry";
import { createTaskStoreClient } from "./check-helpers.ts";
import type { CronJobLike } from "./loop-cron-classifier.ts";
import {
  buildClaimPrRequest,
  createLoopOrchestrator,
  createLoopOrchestratorGetter,
  DISPATCH_ERROR_SKIP_REASON,
  formatPreClaimMarker,
  type LoopOrchestratorDeps,
  type LoopOrchestratorProductionOptions,
  NO_PROGRESS_SKIP_REASON,
  resolvePhaseCommand,
} from "./loop-orchestrator.ts";
import type { PatchStateSnapshot } from "./patch-outcome-check.ts";
import type { WorkQueueReporter } from "./work-queue-reporter.ts";
import {
  type RankedWorkItem,
  rankWorkItems,
  type WorkPrCandidate,
  type WorkTaskCandidate,
} from "./work-selector.ts";

// ─── Stub reporter ──────────────────────────────────────────────────────────

interface CreateCall {
  commandVariant?: string;
  cronId: string;
  phaseId?: string;
  itemType?: string;
  itemId?: string;
}
interface CompleteCall {
  cronId: string;
  runId: string | null;
  outcome: "completed" | "failed";
  opts?: import("@app-vitals/agent-runtime/cron-run-reporter").RunReportOpts;
  phaseId?: string;
  itemType?: string;
  itemId?: string;
}
interface SkipCall {
  cronId: string;
  runId: string | null;
  skipReason: string;
  opts?: import("@app-vitals/agent-runtime/cron-run-reporter").RunReportOpts;
  phaseId?: string;
  itemType?: string;
  itemId?: string;
}
interface ProgressCall {
  cronId: string;
  runId: string | null;
  modelBreakdown: ModelBreakdownEntry[];
  lastHeartbeatAt: Date;
  skillUsage?: RunTelemetry["skillUsage"];
}
/** DTW-1.3 — one recorded recordSessionId() call. */
interface SessionIdCall {
  cronId: string;
  runId: string | null;
  sessionId: string;
}

function makeRecordingReporter(): {
  reporter: CronRunReporter;
  creates: CreateCall[];
  completes: CompleteCall[];
  skips: SkipCall[];
  progressCalls: ProgressCall[];
  sessionIdCalls: SessionIdCall[];
} {
  const creates: CreateCall[] = [];
  const completes: CompleteCall[] = [];
  const skips: SkipCall[] = [];
  const progressCalls: ProgressCall[] = [];
  const sessionIdCalls: SessionIdCall[] = [];
  let counter = 0;

  const reporter: CronRunReporter = {
    async createRun(
      cronId,
      _startedAt,
      phaseId,
      itemType,
      itemId,
      commandVariant,
    ) {
      creates.push({ cronId, phaseId, itemType, itemId, commandVariant });
      counter += 1;
      return `run-${counter}`;
    },
    async completeRun(
      cronId,
      runId,
      _completedAt,
      outcome,
      opts,
      phaseId,
      itemType,
      itemId,
    ) {
      completes.push({
        cronId,
        runId,
        outcome,
        opts,
        phaseId,
        itemType,
        itemId,
      });
    },
    async skipRun(
      cronId,
      runId,
      _completedAt,
      skipReason,
      opts,
      phaseId,
      itemType,
      itemId,
    ) {
      skips.push({
        cronId,
        runId,
        skipReason,
        opts,
        phaseId,
        itemType,
        itemId,
      });
    },
    async recordProgress(
      cronId,
      runId,
      modelBreakdown,
      lastHeartbeatAt,
      skillUsage,
    ) {
      progressCalls.push({
        cronId,
        runId,
        modelBreakdown,
        lastHeartbeatAt,
        skillUsage,
      });
    },
    async recordSessionId(cronId, runId, sessionId) {
      sessionIdCalls.push({ cronId, runId, sessionId });
    },
  };

  return {
    reporter,
    creates,
    completes,
    skips,
    progressCalls,
    sessionIdCalls,
  };
}

// ─── Stub skip tracker (SKT-2.1) ────────────────────────────────────────────

interface SkipTrackerCall {
  itemType: "task" | "pr";
  recordId: string;
  reason?: string;
}

/**
 * A recording stub for the recordSkip/resetSkip deps — analogous to
 * makeRecordingReporter above. Both fns never throw by default (matching the
 * fire-and-forget contract); pass a custom `recordSkip`/`resetSkip` fn to
 * script a rejection for the "errors don't propagate" test.
 *
 * `recordSkip`'s third `reason` param (SRB-1.1) is recorded on each call —
 * every skip-reason category now feeds the task-store's reason-aware
 * skip-streak (the former isDeferredCategory/isSameBranchSiblingBusy
 * exemption is gone), so tests assert on the captured reason, not just
 * whether recordSkip fired.
 */
function makeRecordingSkipTracker(overrides?: {
  recordSkip?: (
    itemType: "task" | "pr",
    recordId: string,
    reason?: string,
  ) => Promise<void>;
  resetSkip?: (itemType: "task" | "pr", recordId: string) => Promise<void>;
}): {
  recordSkip: (
    itemType: "task" | "pr",
    recordId: string,
    reason?: string,
  ) => Promise<void>;
  resetSkip: (itemType: "task" | "pr", recordId: string) => Promise<void>;
  recordCalls: SkipTrackerCall[];
  resetCalls: SkipTrackerCall[];
} {
  const recordCalls: SkipTrackerCall[] = [];
  const resetCalls: SkipTrackerCall[] = [];

  const recordSkip = async (
    itemType: "task" | "pr",
    recordId: string,
    reason?: string,
  ): Promise<void> => {
    recordCalls.push({ itemType, recordId, reason });
    if (overrides?.recordSkip)
      await overrides.recordSkip(itemType, recordId, reason);
  };
  const resetSkip = async (
    itemType: "task" | "pr",
    recordId: string,
  ): Promise<void> => {
    resetCalls.push({ itemType, recordId });
    if (overrides?.resetSkip) await overrides.resetSkip(itemType, recordId);
  };

  return { recordSkip, resetSkip, recordCalls, resetCalls };
}

// ─── Stub work queue reporter ───────────────────────────────────────────────

interface SnapshotCall {
  computedAt: string;
  items: RankedWorkItem[];
}

function makeRecordingWorkQueueReporter(): {
  reporter: WorkQueueReporter;
  snapshots: SnapshotCall[];
} {
  const snapshots: SnapshotCall[] = [];
  const reporter: WorkQueueReporter = {
    async reportSnapshot(snapshot) {
      snapshots.push({
        computedAt: snapshot.computedAt,
        items: snapshot.items,
      });
    },
  };
  return { reporter, snapshots };
}

// ─── Stub Sentry client (LO-1.1) ────────────────────────────────────────────

/**
 * A fake ErrorCapturingClient whose `withScope` genuinely forks a per-call
 * tag bag using node:async_hooks's `AsyncLocalStorage` — the same
 * primitive @sentry/bun's async context strategy uses under the hood — so
 * this fake exercises real per-async-context isolation semantics rather
 * than a simplified approximation. A naive stack (push on enter, pop on
 * exit) would look correct for sequential calls but is WRONG under
 * concurrency: two `withScope` calls interleaved on the event loop would
 * push/pop out of order, letting one call's `captureException` see the
 * OTHER call's tags (a real bug this fake must not itself introduce — see
 * the concurrent isolation test below, which specifically catches this
 * class of bug). `AsyncLocalStorage.run()` binds the fork to the async
 * execution context itself, so `captureException` called from inside
 * `callback`'s continuation always reads the correct fork regardless of
 * interleaving with sibling calls. `captureException` snapshots (not
 * references) whichever fork is active in `als.getStore()` at call time; a
 * bare `Sentry.setTag()`-style implementation (one shared mutable object,
 * no forking at all) would make every captured exception see the LAST tag
 * written — exactly the failure mode the isolation tests below must catch.
 */
function makeFakeSentryClient(): {
  client: ErrorCapturingClient;
  captured: Array<{ err: unknown; tags: Record<string, string> }>;
  capturedMessages: string[];
} {
  const captured: Array<{ err: unknown; tags: Record<string, string> }> = [];
  const capturedMessages: string[] = [];
  const als = new AsyncLocalStorage<Record<string, string>>();

  const client: ErrorCapturingClient = {
    captureException: (err: unknown) => {
      const active = als.getStore() ?? {};
      captured.push({ err, tags: { ...active } });
    },
    captureMessage: (message: string) => {
      capturedMessages.push(message);
    },
    withScope: async <T>(
      callback: (scope: ScopeTagSetter) => Promise<T>,
    ): Promise<T> => {
      // Fork: a brand-new tag bag per call, seeded from nothing (real
      // Sentry.withScope forks the CURRENT scope's tags too, but no
      // production call site here relies on inherited tags, so an empty
      // fork is sufficient and keeps the isolation property maximally
      // strict).
      const forked: Record<string, string> = {};
      return als.run(forked, () =>
        callback({
          setTag: (key: string, value: string) => {
            forked[key] = value;
            return undefined;
          },
        }),
      );
    },
  };

  return { client, captured, capturedMessages };
}

// ─── Stub runner ──────────────────────────────────────────────────────────

/** Records each dispatched message and returns a scripted result per call. */
function makeRunner(results: (string | ClaudeRunResult)[] = []): {
  runner: (
    message: string,
    onProgress?: ProgressCallback,
  ) => Promise<ClaudeRunResult>;
  messages: string[];
} {
  const messages: string[] = [];
  let idx = 0;
  const runner = async (
    message: string,
    _onProgress?: ProgressCallback,
  ): Promise<ClaudeRunResult> => {
    messages.push(message);
    const scripted = results[idx];
    idx += 1;
    if (scripted === undefined) return { result: "done" };
    if (typeof scripted === "string") return { result: scripted };
    return scripted;
  };
  return { runner, messages };
}

/**
 * A runner that drains a shared candidate pool: on each dispatch it records
 * the message and marks the oldest still-unconsumed candidate matching the
 * dispatched command's phase as consumed, so the next collection pass no
 * longer returns it. This models the real drain end-to-end without brittle
 * per-iteration candidate arrays.
 */
function makeDrainingRunner(
  pools: {
    devTask?: WorkTaskCandidate[];
    review?: WorkPrCandidate[];
    patch?: WorkPrCandidate[];
    merge?: WorkPrCandidate[];
  },
  consumed: Set<string>,
  results: (string | ClaudeRunResult)[] = [],
): {
  runner: (
    message: string,
    onProgress?: ProgressCallback,
  ) => Promise<ClaudeRunResult>;
  messages: string[];
} {
  const messages: string[] = [];
  const commandToPool: Record<string, { id: string; age: string }[]> = {
    "/shipwright:dev-task": (pools.devTask ?? []).map((t) => ({
      id: t.id,
      age: t.createdAt,
    })),
    "/shipwright:review": (pools.review ?? []).map((p) => ({
      id: p.id,
      age: p.age,
    })),
    "/shipwright:patch": (pools.patch ?? []).map((p) => ({
      id: p.id,
      age: p.age,
    })),
    "/shipwright:merge": (pools.merge ?? []).map((p) => ({
      id: p.id,
      age: p.age,
    })),
  };
  let idx = 0;
  const runner = async (
    message: string,
    _onProgress?: ProgressCallback,
  ): Promise<ClaudeRunResult> => {
    messages.push(message);
    // The message is formatCronMessage(loopCronId, "<command> <itemId>") —
    // i.e. "[Cron job: ...] Current time: ...\n\n<command> <itemId>". Match
    // by scanning for the command anywhere in the message (not just as a
    // prefix) since the trailing item id varies per dispatch and the tag
    // prefix now precedes the command.
    const command = Object.keys(commandToPool).find((c) => message.includes(c));
    // Consume the oldest unconsumed candidate of this command's phase.
    const candidates = (command ? commandToPool[command] : []) ?? [];
    const sorted = candidates
      .filter((c) => !consumed.has(c.id))
      .sort((a, b) => (a.age < b.age ? -1 : 1));
    if (sorted[0]) consumed.add(sorted[0].id);

    const scripted = results[idx];
    idx += 1;
    if (scripted === undefined) return { result: "done" };
    if (typeof scripted === "string") return { result: scripted };
    return scripted;
  };
  return { runner, messages };
}

// ─── Candidate fixtures ──────────────────────────────────────────────────────

function task(
  id: string,
  createdAt: string,
  overrides: Partial<WorkTaskCandidate> = {},
): WorkTaskCandidate {
  return { id, createdAt, ...overrides };
}

function pr(
  id: string,
  age: string,
  phase: "review" | "patch" | "merge",
  overrides: Partial<WorkPrCandidate> = {},
): WorkPrCandidate {
  return { id, age, phase, commitSha: `${id}-sha`, ...overrides };
}

/**
 * Asserts that each dispatched message is the given command string wrapped
 * via formatCronMessage("shipwright-loop", command) — i.e. tagged with
 * `[Cron job: shipwright-loop] Current time: ...` so it's excluded from
 * downstream time-tracking session-merging (LCT-1.1). Timestamp-agnostic by
 * design: only the tag prefix and the trailing command are checked.
 */
function expectDispatchedCommands(
  messages: string[],
  commands: string[],
  loopCronId = "shipwright-loop",
): void {
  expect(messages).toHaveLength(commands.length);
  messages.forEach((message, i) => {
    expect(message).toStartWith(`[Cron job: ${loopCronId}] Current time:`);
    expect(message).toEndWith(`\n\n${commands[i]}`);
  });
}

// ─── Deps builder ────────────────────────────────────────────────────────────

interface MakeDepsOptions {
  devTaskCandidates?:
    | WorkTaskCandidate[]
    | (() => Promise<WorkTaskCandidate[]>);
  // PDR-4.1 autonomous plan-session phase pool. Defaults to empty, and the
  // phase itself is gated behind both the shipwright-plan toggle and
  // SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED, so existing tests that
  // don't pass this option are unaffected.
  planCandidates?: WorkTaskCandidate[] | (() => Promise<WorkTaskCandidate[]>);
  reviewCandidates?: WorkPrCandidate[] | (() => Promise<WorkPrCandidate[]>);
  patchCandidates?: WorkPrCandidate[] | (() => Promise<WorkPrCandidate[]>);
  mergeCandidates?: WorkPrCandidate[] | (() => Promise<WorkPrCandidate[]>);
  runner?: LoopOrchestratorDeps["runner"];
  reporter?: CronRunReporter;
  // DTW-1.3: live task-state probe used by the dev-task auto-resume loop.
  // Defaults to a stub that always resolves null ("gone" → never resume), so
  // existing tests that don't pass it are unaffected.
  getTaskState?: LoopOrchestratorDeps["getTaskState"];
  getTaskProgress?: LoopOrchestratorDeps["getTaskProgress"];
  // DTW-1.3: this agent's claim identity, and the per-dispatch session-key
  // cleanup hook. Both undefined by default (ownership gate skipped, no
  // cleanup), so existing tests are unaffected.
  agentId?: string;
  clearSessionKey?: (key: string) => Promise<void>;
  cleanupWorktree?: LoopOrchestratorDeps["cleanupWorktree"];
  isCleanupEnabled?: LoopOrchestratorDeps["isCleanupEnabled"];
  workQueueReporter?: WorkQueueReporter;
  loopCronId?: string;
  // Records which qualification functions were actually invoked.
  calls?: string[];
  // Set of dispatched-item ids that must stop qualifying — shared across the
  // stubs to model "a claimed item no longer appears as a candidate", giving a
  // deterministic drain without brittle per-iteration arrays.
  consumed?: Set<string>;
  // Direct raw-callable override for the dev-task qualification fn — used by
  // tests that need full control (e.g. hanging or throwing).
  getDevTaskCandidates?: () => Promise<WorkTaskCandidate[]>;
  // Direct raw-callable override for the plan qualification fn (PDR-4.1) —
  // same escape hatch as getDevTaskCandidates above.
  getPlanCandidates?: () => Promise<WorkTaskCandidate[]>;
  // Command phase pool; inert unless the shipwright-command job is enabled.
  commandCandidates?: WorkTaskCandidate[];
  reportSystemCronBlocked?: LoopOrchestratorDeps["reportSystemCronBlocked"];
  // Pre-claim hook (CBD-1.2) invoked before dispatching a winning dev-task
  // item. Defaults to a stub that always resolves true (claim succeeds), so
  // existing tests that don't pass this option are unaffected.
  claimTask?: (taskId: string) => Promise<boolean>;
  // Pre-claim hook (CBD-1.3) invoked before dispatching a winning PR item.
  // Defaults to a stub that echoes the candidate's id+commitSha (claim
  // succeeds), so existing tests that don't pass this option are unaffected.
  claimPr?: (
    pr: WorkPrCandidate,
  ) => Promise<{ id: string; commitSha: string } | null>;
  // Skip-tracking hooks (SKT-2.1). Default to recording stubs that never
  // throw, following the claimTask/claimPr default-stub pattern above.
  recordSkip?: (
    itemType: "task" | "pr",
    recordId: string,
    reason?: string,
  ) => Promise<void>;
  resetSkip?: (itemType: "task" | "pr", recordId: string) => Promise<void>;
  // PSL-2.1: PR progress reader used to snapshot progress around a [silent]
  // dispatch. Undefined by default (production-optional), so existing tests
  // are unaffected.
  getPrProgress?: LoopOrchestratorDeps["getPrProgress"];
  gateRecorder?: LoopOrchestratorDeps["gateRecorder"];
  // SLS-1.1: live patch-state reader/escalator. Undefined by default.
  patchOutcome?: LoopOrchestratorDeps["patchOutcome"];
  // PRL-1.3: live PR claim reader + release hook. Undefined by default.
  getPrState?: LoopOrchestratorDeps["getPrState"];
  releasePr?: LoopOrchestratorDeps["releasePr"];
  // LO-1.1: optional injected Sentry client double — undefined by default
  // (matching production's optional-by-convention sentryClient), so existing
  // tests that don't pass this option are unaffected.
  sentryClient?: ErrorCapturingClient;
}

/**
 * A qualification stub that returns its candidate pool minus any ids already
 * consumed (dispatched) this run — mirroring real qualification, where a
 * claimed/dispatched item stops qualifying on the next collection pass. A
 * function value bypasses the pool for full control (e.g. throwing, hanging).
 */
function poolStub<T extends { id: string }>(
  name: string,
  pool: T[] | (() => Promise<T[]>) | undefined,
  consumed: Set<string>,
  calls?: string[],
): () => Promise<T[]> {
  if (typeof pool === "function") {
    return async () => {
      calls?.push(name);
      return pool();
    };
  }
  const items = pool ?? [];
  return async () => {
    calls?.push(name);
    return items.filter((it) => !consumed.has(it.id));
  };
}

// A claimTask stub that succeeds and marks the task consumed, matching real
// claimTask semantics (a successful claim removes the item from candidacy).
// Needed anywhere a dispatch throw is exercised — without it, CBD-2.3's
// caught-and-isolated dispatch throw would keep re-selecting the same
// always-failing item forever instead of the tick resolving after one
// dispatch.
function consumingClaimTask(consumed: Set<string>) {
  return async (taskId: string) => {
    consumed.add(taskId);
    return true;
  };
}

function makeDeps(options: MakeDepsOptions = {}): LoopOrchestratorDeps {
  const calls = options.calls;
  const consumed = options.consumed ?? new Set<string>();
  const baseRunner = options.runner ?? makeRunner().runner;
  return {
    getDevTaskCandidates:
      options.getDevTaskCandidates ??
      poolStub("devTask", options.devTaskCandidates, consumed, calls),
    getPlanCandidates:
      options.getPlanCandidates ??
      poolStub("plan", options.planCandidates, consumed, calls),
    getCommandCandidates: poolStub(
      "command",
      options.commandCandidates,
      consumed,
      calls,
    ),
    reportSystemCronBlocked: options.reportSystemCronBlocked,
    getReviewCandidates: poolStub(
      "review",
      options.reviewCandidates,
      consumed,
      calls,
    ),
    getPatchCandidates: poolStub(
      "patch",
      options.patchCandidates,
      consumed,
      calls,
    ),
    getMergeCandidates: poolStub(
      "merge",
      options.mergeCandidates,
      consumed,
      calls,
    ),
    runner: baseRunner,
    cronRunReporter: options.reporter ?? makeRecordingReporter().reporter,
    workQueueReporter:
      options.workQueueReporter ?? makeRecordingWorkQueueReporter().reporter,
    loopCronId: options.loopCronId ?? "shipwright-loop",
    clock: FixedClock(new Date("2026-07-10T00:00:00Z")),
    claimTask: options.claimTask ?? (async () => true),
    claimPr:
      options.claimPr ??
      (async (pr: WorkPrCandidate) => ({
        id: pr.id,
        commitSha: pr.commitSha,
      })),
    recordSkip: options.recordSkip ?? (async () => {}),
    resetSkip: options.resetSkip ?? (async () => {}),
    getTaskState: options.getTaskState ?? (async () => null),
    getTaskProgress: options.getTaskProgress,
    getPrProgress: options.getPrProgress,
    gateRecorder: options.gateRecorder,
    patchOutcome: options.patchOutcome,
    getPrState: options.getPrState,
    releasePr: options.releasePr,
    agentId: options.agentId,
    clearSessionKey: options.clearSessionKey,
    cleanupWorktree: options.cleanupWorktree,
    isCleanupEnabled: options.isCleanupEnabled,
    sentryClient: options.sentryClient,
  };
}

// ─── Job fixtures ────────────────────────────────────────────────────────────

function job(name: string, enabled: boolean): CronJobLike {
  return { id: name, name, enabled, parentCronId: "shipwright-loop" };
}

const ALL_PHASES_ON: CronJobLike[] = [
  job("shipwright-dev-task", true),
  job("shipwright-review", true),
  job("shipwright-patch", true),
];

// ─── console.warn capture ──────────────────────────────────────────────────

// Captures console.warn calls for the duration of `fn`, restoring the
// original afterward even if `fn` throws.
async function withCapturedWarnings(
  fn: () => Promise<void>,
): Promise<string[]> {
  const warnMessages: string[] = [];
  const originalWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    warnMessages.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.warn = originalWarn;
  }
  return warnMessages;
}

// ─── console.error capture (LPF-7.2) ────────────────────────────────────────

// Captures console.error calls for the duration of `fn`, restoring the
// original afterward even if `fn` throws. Mirrors withCapturedWarnings above
// — used to assert on the busy-stall escalation's console.error call without
// touching the console.warn capture used by the non-escalated busy-skip path.
async function withCapturedErrors(fn: () => Promise<void>): Promise<string[]> {
  const errorMessages: string[] = [];
  const originalError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    errorMessages.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.error = originalError;
  }
  return errorMessages;
}

// ─── console.log / console.info capture (LTO-1.1) ──────────────────────────

// Captures console.log AND console.info calls for the duration of `fn`,
// restoring both originals afterward even if `fn` throws. Used to assert on
// the distinguishable no-op-reason logs runLoopTick emits for the busy /
// backoff-active / genuinely-empty / backoff-newly-engaging paths, without
// caring which of the two methods a given call site happens to use.
async function withCapturedLogs(fn: () => Promise<void>): Promise<string[]> {
  const logMessages: string[] = [];
  const originalLog = console.log.bind(console);
  const originalInfo = console.info.bind(console);
  const capture = (...args: unknown[]) => {
    logMessages.push(args.map(String).join(" "));
  };
  console.log = capture;
  console.info = capture;
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.info = originalInfo;
  }
  return logMessages;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("createLoopOrchestratorGetter", () => {
  test("calls createOrchestrator once on first invocation with the provided loopCronId", async () => {
    const { reporter } = makeRecordingReporter();
    const { runner } = makeRunner();
    const calls: Array<{ loopCronId: string | undefined }> = [];

    const fakeCreateOrchestrator = async (
      opts: LoopOrchestratorProductionOptions,
    ) => {
      calls.push({ loopCronId: opts.loopCronId });
      return async (_jobs: CronJobLike[]) => {
        // stub orchestrator
      };
    };

    const getter = createLoopOrchestratorGetter({
      runner,
      cronRunReporter: reporter,
      workQueueReporter: makeRecordingWorkQueueReporter().reporter,
      createOrchestrator: fakeCreateOrchestrator,
    });

    const orch1 = await getter("real-cron-id-123");
    expect(calls).toEqual([{ loopCronId: "real-cron-id-123" }]);
    expect(orch1).toBeDefined();
  });

  test("memoizes the orchestrator and never calls createOrchestrator twice", async () => {
    const { reporter } = makeRecordingReporter();
    const { runner } = makeRunner();
    const calls: Array<{ loopCronId: string | undefined }> = [];

    const fakeCreateOrchestrator = async (
      opts: LoopOrchestratorProductionOptions,
    ) => {
      calls.push({ loopCronId: opts.loopCronId });
      return async (_jobs: CronJobLike[]) => {
        // stub orchestrator
      };
    };

    const getter = createLoopOrchestratorGetter({
      runner,
      cronRunReporter: reporter,
      workQueueReporter: makeRecordingWorkQueueReporter().reporter,
      createOrchestrator: fakeCreateOrchestrator,
    });

    const orch1 = await getter("real-cron-id-123");
    const orch2 = await getter("different-id-456");

    // Should only be called once, with the first ID, and the second call
    // should return the same orchestrator
    expect(calls).toEqual([{ loopCronId: "real-cron-id-123" }]);
    expect(orch1).toBe(orch2);
  });

  test("resets memoization on rejection and retries on next call", async () => {
    const { reporter } = makeRecordingReporter();
    const { runner } = makeRunner();
    const calls: Array<{ loopCronId: string | undefined; attempt: number }> =
      [];
    let attempt = 0;

    const fakeCreateOrchestrator = async (
      opts: LoopOrchestratorProductionOptions,
    ) => {
      attempt += 1;
      calls.push({ loopCronId: opts.loopCronId, attempt });
      if (attempt === 1) {
        throw new Error("transient failure");
      }
      return async (_jobs: CronJobLike[]) => {
        // stub orchestrator
      };
    };

    const getter = createLoopOrchestratorGetter({
      runner,
      cronRunReporter: reporter,
      workQueueReporter: makeRecordingWorkQueueReporter().reporter,
      createOrchestrator: fakeCreateOrchestrator,
    });

    // First call fails
    try {
      await getter("real-cron-id-123");
    } catch (e) {
      expect((e as Error).message).toBe("transient failure");
    }

    // Second call should retry (not use cached rejection)
    const orch = await getter("real-cron-id-123");
    expect(orch).toBeDefined();

    // Should have called createOrchestrator twice (once failed, once succeeded)
    expect(calls).toEqual([
      { loopCronId: "real-cron-id-123", attempt: 1 },
      { loopCronId: "real-cron-id-123", attempt: 2 },
    ]);
  });
});

describe("createLoopOrchestrator", () => {
  test("no-ops when the busy flag is already set from an in-flight tick", async () => {
    // First tick's qualification hangs until we release it, so the tick is
    // still draining when the second tick fires.
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const messages: string[] = [];

    const deps = makeDeps({
      getDevTaskCandidates: async () => {
        await gate;
        return [];
      },
      runner: async (m: string) => {
        messages.push(m);
        return { result: "done" };
      },
    });
    const loop = createLoopOrchestrator(deps);

    const skipped: string[] = [];
    const first = loop(ALL_PHASES_ON, () => skipped.push("first"));
    // Second call while first is still draining — must no-op immediately, and
    // say so: it never reached GitHub.
    await loop(ALL_PHASES_ON, () => skipped.push("second"));
    expect(messages).toEqual([]);

    release();
    await first;
    expect(skipped).toEqual(["second"]);
    // First tick found nothing → still no dispatch.
    expect(messages).toEqual([]);
  });

  test("LPF-7.1: the busy-flag no-op warns a distinguishable message including elapsed busy time before returning", async () => {
    // First tick's qualification hangs until we release it, so the second
    // tick fires while the first is still draining and hits the busy guard.
    // A mutable clock lets us advance wall-clock time between busy=true
    // (set at the top of the first tick) and the second tick's busy-skip, so
    // the elapsed-time content in the warn message is genuinely exercised
    // rather than trivially 0ms.
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const { clock, advanceMs } = makeMutableClockForBackoff(
      "2026-01-01T00:00:00Z",
    );

    const deps = {
      ...makeDeps({
        getDevTaskCandidates: async () => {
          await gate;
          return [];
        },
      }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    const first = loop(ALL_PHASES_ON);
    advanceMs(5000);
    const warnMessages = await withCapturedWarnings(async () => {
      // Second call while first is still draining — must no-op immediately
      // and warn a distinguishable "busy" message (including elapsed busy
      // time) before returning.
      await loop(ALL_PHASES_ON);
    });

    release();
    await first;

    expect(warnMessages.length).toBeGreaterThan(0);
    const busyLogs = warnMessages.filter(
      (msg) => msg.toLowerCase().includes("busy") || msg.includes("draining"),
    );
    expect(busyLogs.length).toBeGreaterThan(0);
    // Must surface the elapsed time since busySince (5000ms, derived from the
    // injected clock, not a raw Date.now()/new Date() call).
    expect(busyLogs.some((msg) => msg.includes("5000"))).toBe(true);
  });

  test("LPF-7.2: a busy-skip at or below the stall threshold still logs via console.warn, not console.error", async () => {
    // Same two-tick-overlap-with-gate pattern as the LPF-7.1 test above, but
    // advances the clock to exactly the BUSY_STALL_THRESHOLD_MS boundary —
    // still within the safety margin, so the existing (unescalated) warn
    // behavior must be unchanged and console.error must not fire.
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const { clock, advanceMs } = makeMutableClockForBackoff(
      "2026-01-01T00:00:00Z",
    );

    const deps = {
      ...makeDeps({
        getDevTaskCandidates: async () => {
          await gate;
          return [];
        },
      }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    const first = loop(ALL_PHASES_ON);
    // Exactly at the threshold (35 minutes) — must NOT escalate, since the
    // escalation is defined as strictly beyond the threshold.
    advanceMs(35 * 60 * 1000);

    let errorMessages: string[] = [];
    const warnMessages = await withCapturedWarnings(async () => {
      errorMessages = await withCapturedErrors(async () => {
        await loop(ALL_PHASES_ON);
      });
    });

    release();
    await first;

    expect(errorMessages).toEqual([]);
    const busyLogs = warnMessages.filter(
      (msg) => msg.toLowerCase().includes("busy") || msg.includes("draining"),
    );
    expect(busyLogs.length).toBeGreaterThan(0);
    expect(busyLogs.some((msg) => msg.includes(String(35 * 60 * 1000)))).toBe(
      true,
    );
  });

  test("LPF-7.2: a busy-skip beyond the stall threshold escalates to console.error with a stuck/wedged message", async () => {
    // Same pattern, but advances the clock well past BUSY_STALL_THRESHOLD_MS
    // — a prior tick draining this long can no longer self-recover (claude.ts
    // caps a single runner() call at 30 minutes), so this must escalate to
    // console.error with wording that clearly signals a stuck/wedged tick,
    // not an ordinary busy overlap.
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const { clock, advanceMs } = makeMutableClockForBackoff(
      "2026-01-01T00:00:00Z",
    );

    const deps = {
      ...makeDeps({
        getDevTaskCandidates: async () => {
          await gate;
          return [];
        },
      }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    const first = loop(ALL_PHASES_ON);
    // Well beyond the threshold (40 minutes) — must escalate.
    advanceMs(40 * 60 * 1000);

    let warnMessages: string[] = [];
    const errorMessages = await withCapturedErrors(async () => {
      warnMessages = await withCapturedWarnings(async () => {
        await loop(ALL_PHASES_ON);
      });
    });

    release();
    await first;

    expect(errorMessages.length).toBeGreaterThan(0);
    const stuckLogs = errorMessages.filter(
      (msg) =>
        msg.toLowerCase().includes("stuck") ||
        msg.toLowerCase().includes("wedged"),
    );
    expect(stuckLogs.length).toBeGreaterThan(0);
    expect(stuckLogs.some((msg) => msg.includes(String(40 * 60 * 1000)))).toBe(
      true,
    );
    // This particular busy-skip must not have also warned — it fully
    // escalates to console.error rather than logging both.
    const busyWarnLogs = warnMessages.filter(
      (msg) => msg.toLowerCase().includes("busy") || msg.includes("draining"),
    );
    expect(busyWarnLogs.length).toBe(0);
  });

  test("LPF-7.2: busySince resets per drain iteration — cumulative multi-item drain time does not falsely escalate", async () => {
    // Regression test for the review finding on this PR: busySince used to
    // be set once at tick-start and only cleared when the whole drain
    // finished, so a tick that sequentially dispatches multiple candidates
    // (each its own bounded runner() call) would accumulate elapsed time
    // across all of them. A concurrent tick's busy check would then see
    // cumulative drain time exceeding BUSY_STALL_THRESHOLD_MS and falsely
    // escalate to console.error, even though nothing was actually stuck —
    // the drain was legitimately still working through candidates one at a
    // time. Two 20-minute dispatches (40 minutes cumulative) exceed the
    // 35-minute threshold if measured from tick-start, but must not
    // escalate once busySince resets per iteration.
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let markReachedThirdCollection!: () => void;
    const reachedThirdCollection = new Promise<void>((res) => {
      markReachedThirdCollection = res;
    });
    const { clock, advanceMs } = makeMutableClockForBackoff(
      "2026-01-01T00:00:00Z",
    );

    const consumed = new Set<string>();
    const pool = [
      task("t1", "2026-01-01T00:00:00Z"),
      task("t2", "2026-01-01T00:00:00Z"),
    ];
    let collectionCalls = 0;
    const getDevTaskCandidates = async () => {
      collectionCalls += 1;
      if (collectionCalls <= 2) {
        return pool.filter((t) => !consumed.has(t.id));
      }
      // Third collection call: both candidates are already dispatched —
      // hang here so the tick is still "busy" (never reaches the drain's
      // natural exit) when the second, overlapping tick fires below.
      markReachedThirdCollection();
      await gate;
      return [];
    };
    const runner = async (): Promise<ClaudeRunResult> => {
      // Each dispatch takes 20 (simulated) minutes.
      advanceMs(20 * 60 * 1000);
      return { result: "done" };
    };

    const deps = {
      ...makeDeps({
        getDevTaskCandidates,
        claimTask: consumingClaimTask(consumed),
        runner,
      }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    const first = loop(ALL_PHASES_ON);
    // Deterministically wait until both dispatches have completed and the
    // drain has reached (and hung on) its third collection call, instead of
    // guessing a number of microtask ticks.
    await reachedThirdCollection;

    let errorMessages: string[] = [];
    const warnMessages = await withCapturedWarnings(async () => {
      errorMessages = await withCapturedErrors(async () => {
        await loop(ALL_PHASES_ON);
      });
    });

    release();
    await first;

    expect(errorMessages).toEqual([]);
    const busyLogs = warnMessages.filter(
      (msg) => msg.toLowerCase().includes("busy") || msg.includes("draining"),
    );
    expect(busyLogs.length).toBeGreaterThan(0);
    // The reported elapsed time must reflect only the current (third,
    // hung) iteration — effectively 0ms since its own busySince reset, not
    // the ~40 cumulative minutes both dispatches took.
    expect(busyLogs.some((msg) => msg.includes(String(40 * 60 * 1000)))).toBe(
      false,
    );
  });

  test("LPF-7.2 + DTW-1.3: busySince resets per dispatch attempt — a multi-resume dev-task dispatch does not falsely escalate", async () => {
    // Regression test for the review finding on this PR: DTW-1.3's auto-resume
    // loop lets ONE dev-task dispatch make up to 4 sequential runner() calls
    // (1 initial + MAX_AUTO_RESUMES), each independently bounded by claude.ts's
    // 30-minute ceiling — so a single drain iteration can now legitimately run
    // for ~2 hours. With busySince reset only per drain ITERATION, a concurrent
    // tick firing mid-resume-loop would see that cumulative time cross
    // BUSY_STALL_THRESHOLD_MS (35 min) and emit a false, Sentry-eligible
    // "stuck/wedged" console.error on a perfectly healthy dispatch. Four
    // 20-minute attempts (80 minutes cumulative) blow well past the threshold
    // if measured from iteration start, but must not escalate once busySince
    // re-baselines per attempt.
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let markReachedLastResume!: () => void;
    const reachedLastResume = new Promise<void>((res) => {
      markReachedLastResume = res;
    });
    const { clock, advanceMs } = makeMutableClockForBackoff(
      "2026-01-01T00:00:00Z",
    );

    const consumed = new Set<string>();
    let runnerCalls = 0;
    const runner = async (): Promise<ClaudeRunResult> => {
      runnerCalls += 1;
      // Each attempt takes 20 (simulated) minutes — under the 30-minute
      // runner() ceiling the threshold is calibrated against.
      advanceMs(20 * 60 * 1000);
      if (runnerCalls === 4) {
        // Final resume: hang here so the overlapping tick below fires while
        // this dispatch is still inside its resume loop.
        markReachedLastResume();
        await gate;
      }
      return { result: "done" };
    };

    const deps = {
      ...makeDeps({
        devTaskCandidates: [task("DTW-BUSY-1", "2026-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
        consumed,
        // Never terminal, still ours → the resume loop runs to its full cap.
        getTaskState: async () => ({
          status: "in_progress",
          claimedBy: null,
        }),
        runner,
      }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    const first = loop(ALL_PHASES_ON);
    await reachedLastResume;

    let errorMessages: string[] = [];
    const warnMessages = await withCapturedWarnings(async () => {
      errorMessages = await withCapturedErrors(async () => {
        await loop(ALL_PHASES_ON);
      });
    });

    release();
    await first;

    // 1 initial + 3 resumes actually ran.
    expect(runnerCalls).toBe(4);
    // The concurrent tick must NOT have escalated to the stuck/wedged error.
    expect(errorMessages).toEqual([]);
    const busyLogs = warnMessages.filter(
      (msg) => msg.toLowerCase().includes("busy") || msg.includes("draining"),
    );
    expect(busyLogs.length).toBeGreaterThan(0);
    // Elapsed reflects only the in-flight 4th attempt (20 min), not the
    // 80-minute cumulative resume loop.
    expect(busyLogs.some((msg) => msg.includes(String(20 * 60 * 1000)))).toBe(
      true,
    );
    expect(busyLogs.some((msg) => msg.includes(String(80 * 60 * 1000)))).toBe(
      false,
    );
  });

  test("skips disabled phases: a disabled phase's qualification fn is never called", async () => {
    const calls: string[] = [];
    const deps = makeDeps({ calls });
    const loop = createLoopOrchestrator(deps);

    await loop([
      job("shipwright-dev-task", true),
      job("shipwright-review", false),
      job("shipwright-patch", false),
    ]);

    expect(calls).toContain("devTask");
    expect(calls).not.toContain("review");
    expect(calls).not.toContain("patch");
  });

  test("dispatches /shipwright:dev-task for a winning task", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
    );
    const deps = makeDeps({ devTaskCandidates, runner, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expectDispatchedCommands(messages, ["/shipwright:dev-task SWC-1.1"]);
  });

  test("dispatches /shipwright:review for a winning review PR", async () => {
    const consumed = new Set<string>();
    const reviewCandidates = [pr("acme/x#1", "2026-01-01T00:00:00Z", "review")];
    const { runner, messages } = makeDrainingRunner(
      { review: reviewCandidates },
      consumed,
    );
    const deps = makeDeps({ reviewCandidates, runner, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-review", true)]);

    // PR dispatches carry a pre-claim marker (CBD-1.3); the default makeDeps
    // claimPr stub echoes the candidate's id+commitSha.
    expectDispatchedCommands(messages, [
      "/shipwright:review acme/x#1 [preclaim:acme/x#1:acme/x#1-sha]",
    ]);
  });

  test("appends a queued gate retry prompt to the dev-task command only", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const reviewCandidates = [pr("acme/x#1", "2026-01-02T00:00:00Z", "review")];
    const { runner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates, review: reviewCandidates },
      consumed,
    );
    const asked: string[] = [];
    const loop = createLoopOrchestrator({
      ...makeDeps({ devTaskCandidates, reviewCandidates, runner, consumed }),
      takeGateRetryPrompt: (id) => {
        asked.push(id);
        return id === "SWC-1.1" ? "[gate-retry] MARKER" : undefined;
      },
    });

    await loop([
      job("shipwright-dev-task", true),
      job("shipwright-review", true),
    ]);

    expectDispatchedCommands(messages, [
      "/shipwright:dev-task SWC-1.1 [gate-retry] MARKER",
      "/shipwright:review acme/x#1 [preclaim:acme/x#1:acme/x#1-sha]",
    ]);
    // Only the dev-task dispatch consults the retry prompt.
    expect(asked).toEqual(["SWC-1.1"]);
  });

  test("dispatches /shipwright:patch for a winning patch PR", async () => {
    const consumed = new Set<string>();
    const patchCandidates = [pr("acme/x#2", "2026-01-01T00:00:00Z", "patch")];
    const { runner, messages } = makeDrainingRunner(
      { patch: patchCandidates },
      consumed,
    );
    const deps = makeDeps({ patchCandidates, runner, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-patch", true)]);

    expectDispatchedCommands(messages, [
      "/shipwright:patch acme/x#2 [preclaim:acme/x#2:acme/x#2-sha]",
    ]);
  });

  test("merge-only tick (merge enabled) dispatches /shipwright:merge with the pre-claim marker for the oldest eligible PR", async () => {
    const consumed = new Set<string>();
    const mergeCandidates = [
      pr("acme/x#8", "2026-01-02T00:00:00Z", "merge"),
      pr("acme/x#7", "2026-01-01T00:00:00Z", "merge"),
    ];
    const { runner, messages } = makeDrainingRunner(
      { merge: mergeCandidates },
      consumed,
    );
    const deps = makeDeps({
      mergeCandidates,
      runner,
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-merge", true)]);

    expectDispatchedCommands(messages, [
      "/shipwright:merge acme/x#7 [preclaim:acme/x#7:acme/x#7-sha]",
      "/shipwright:merge acme/x#8 [preclaim:acme/x#8:acme/x#8-sha]",
    ]);
  });

  test("with merge disabled the merge provider is never called and behavior is unchanged", async () => {
    const consumed = new Set<string>();
    const mergeCandidates = [pr("acme/x#7", "2026-01-01T00:00:00Z", "merge")];
    const reviewCandidates = [pr("acme/x#3", "2026-01-02T00:00:00Z", "review")];
    const { runner, messages } = makeDrainingRunner(
      { merge: mergeCandidates, review: reviewCandidates },
      consumed,
    );
    const calls: string[] = [];
    const deps = makeDeps({
      mergeCandidates,
      reviewCandidates,
      runner,
      consumed,
      calls,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([
      job("shipwright-merge", false),
      job("shipwright-review", true),
    ]);

    expect(calls).not.toContain("merge");
    expectDispatchedCommands(messages, [
      "/shipwright:review acme/x#3 [preclaim:acme/x#3:acme/x#3-sha]",
    ]);
  });

  test("merge and patch coexist: mixed phases drain in global age order", async () => {
    const consumed = new Set<string>();
    const mergeCandidates = [pr("acme/x#2", "2026-01-02T00:00:00Z", "merge")];
    const patchCandidates = [pr("acme/x#1", "2026-01-01T00:00:00Z", "patch")];
    const reviewCandidates = [pr("acme/x#3", "2026-01-03T00:00:00Z", "review")];
    const { runner, messages } = makeDrainingRunner(
      {
        merge: mergeCandidates,
        patch: patchCandidates,
        review: reviewCandidates,
      },
      consumed,
    );
    const deps = makeDeps({
      mergeCandidates,
      patchCandidates,
      reviewCandidates,
      runner,
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([
      job("shipwright-merge", true),
      job("shipwright-patch", true),
      job("shipwright-review", true),
    ]);

    expectDispatchedCommands(messages, [
      "/shipwright:patch acme/x#1 [preclaim:acme/x#1:acme/x#1-sha]",
      "/shipwright:merge acme/x#2 [preclaim:acme/x#2:acme/x#2-sha]",
      "/shipwright:review acme/x#3 [preclaim:acme/x#3:acme/x#3-sha]",
    ]);
  });

  test("selects the globally-oldest item across phases and drains in age order", async () => {
    // A patch PR is oldest, then a dev task, then a review PR. As each item is
    // dispatched the draining runner marks it consumed, so it stops qualifying
    // on the next collection pass — the loop drains in strict age order across
    // all three phases.
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-02T00:00:00Z")];
    const reviewCandidates = [pr("acme/x#9", "2026-01-03T00:00:00Z", "review")];
    const patchCandidates = [pr("acme/x#5", "2026-01-01T00:00:00Z", "patch")];
    const { runner, messages } = makeDrainingRunner(
      {
        devTask: devTaskCandidates,
        review: reviewCandidates,
        patch: patchCandidates,
      },
      consumed,
    );
    const deps = makeDeps({
      devTaskCandidates,
      reviewCandidates,
      patchCandidates,
      runner,
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    await loop(ALL_PHASES_ON);

    expectDispatchedCommands(messages, [
      "/shipwright:patch acme/x#5 [preclaim:acme/x#5:acme/x#5-sha]",
      "/shipwright:dev-task SWC-1.1",
      "/shipwright:review acme/x#9 [preclaim:acme/x#9:acme/x#9-sha]",
    ]);
  });

  test("never invokes /shipwright:review-patch regardless of that job's enabled state", async () => {
    const consumed = new Set<string>();
    const reviewCandidates = [pr("acme/x#1", "2026-01-01T00:00:00Z", "review")];
    const { runner, messages } = makeDrainingRunner(
      { review: reviewCandidates },
      consumed,
    );
    const deps = makeDeps({ reviewCandidates, runner, consumed });
    const loop = createLoopOrchestrator(deps);

    // review-patch enabled=true must not change what is invoked.
    await loop([
      job("shipwright-review", true),
      job("shipwright-review-patch", true),
    ]);

    expectDispatchedCommands(messages, [
      "/shipwright:review acme/x#1 [preclaim:acme/x#1:acme/x#1-sha]",
    ]);
    expect(messages.some((m) => m.includes("/shipwright:review-patch"))).toBe(
      false,
    );
  });

  test("review-patch enabled state does not change dispatch when disabled either", async () => {
    const consumed = new Set<string>();
    const reviewCandidates = [pr("acme/x#1", "2026-01-01T00:00:00Z", "review")];
    const { runner, messages } = makeDrainingRunner(
      { review: reviewCandidates },
      consumed,
    );
    const deps = makeDeps({ reviewCandidates, runner, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([
      job("shipwright-review", true),
      job("shipwright-review-patch", false),
    ]);

    expectDispatchedCommands(messages, [
      "/shipwright:review acme/x#1 [preclaim:acme/x#1:acme/x#1-sha]",
    ]);
  });

  test("reports itemType/itemId for each PR phase dispatch (review/patch/merge)", async () => {
    const consumed = new Set<string>();
    const { reporter, creates, completes } = makeRecordingReporter();
    const reviewCandidates = [pr("acme/x#9", "2026-01-03T00:00:00Z", "review")];
    const patchCandidates = [pr("acme/x#5", "2026-01-01T00:00:00Z", "patch")];
    const mergeCandidates = [pr("acme/x#3", "2026-01-02T00:00:00Z", "merge")];
    const { runner } = makeDrainingRunner(
      {
        review: reviewCandidates,
        patch: patchCandidates,
        merge: mergeCandidates,
      },
      consumed,
    );
    const deps = makeDeps({
      reviewCandidates,
      patchCandidates,
      mergeCandidates,
      runner,
      reporter,
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([...ALL_PHASES_ON, job("shipwright-merge", true)]);

    // Oldest-first drain order: patch (01-01), merge (01-02), review (01-03).
    expect(
      creates.map((c) => ({ itemType: c.itemType, itemId: c.itemId })),
    ).toEqual([
      { itemType: "pr", itemId: "acme/x#5" },
      { itemType: "pr", itemId: "acme/x#3" },
      { itemType: "pr", itemId: "acme/x#9" },
    ]);
    expect(
      completes.map((c) => ({ itemType: c.itemType, itemId: c.itemId })),
    ).toEqual([
      { itemType: "pr", itemId: "acme/x#5" },
      { itemType: "pr", itemId: "acme/x#3" },
      { itemType: "pr", itemId: "acme/x#9" },
    ]);
  });

  test("reports a tagged createRun/completeRun pair per dispatch", async () => {
    const consumed = new Set<string>();
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-02T00:00:00Z")];
    const mergeCandidates = [pr("acme/x#3", "2026-01-01T00:00:00Z", "merge")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates, merge: mergeCandidates },
      consumed,
    );
    const deps = makeDeps({
      devTaskCandidates,
      mergeCandidates,
      runner,
      reporter,
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([
      job("shipwright-dev-task", true),
      job("shipwright-merge", true),
    ]);

    // Two dispatches → two create/complete pairs, merge first (older).
    expect(creates.map((c) => c.phaseId)).toEqual([
      "shipwright-merge",
      "shipwright-dev-task",
    ]);
    expect(completes.map((c) => c.phaseId)).toEqual([
      "shipwright-merge",
      "shipwright-dev-task",
    ]);
    expect(completes.every((c) => c.outcome === "completed")).toBe(true);
    expect(creates.every((c) => c.cronId === "shipwright-loop")).toBe(true);
    expect(skips).toEqual([]);

    // The winning item's type/id is threaded through create AND complete for
    // both the PR-type and task-type dispatches.
    expect(creates.map((c) => c.itemType)).toEqual(["pr", "task"]);
    expect(creates.map((c) => c.itemId)).toEqual(["acme/x#3", "SWC-1.1"]);
    expect(completes.map((c) => c.itemType)).toEqual(["pr", "task"]);
    expect(completes.map((c) => c.itemId)).toEqual(["acme/x#3", "SWC-1.1"]);
  });

  test("an idle tick with no candidates across all phases reports zero runs", async () => {
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const deps = makeDeps({ reporter });
    const loop = createLoopOrchestrator(deps);

    await loop(ALL_PHASES_ON);

    expect(creates).toEqual([]);
    expect(completes).toEqual([]);
    expect(skips).toEqual([]);
  });

  // ─── Session id wiring (CSI-2.3) ────────────────────────────────────────────
  //
  // Mirrors CSI-2.2's cron-handler.ts wiring, but for dispatch()'s own
  // completeRun/skipRun call sites: runResult.sessionId on success (both the
  // completed and [silent]-marker/skipped branches), err.sessionId on failure
  // (ClaudeRunError/ClaudeTimeoutError only) — see the file's dispatch() catch
  // block.

  test("a completed dispatch forwards runResult.sessionId to completeRun's opts", async () => {
    const consumed = new Set<string>();
    const { reporter, completes } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-SID1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "done", sessionId: "session-completed-1" }],
    );
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("completed");
    expect(completes[0]?.opts?.sessionId).toBe("session-completed-1");
  });

  test("a completed dispatch with no sessionId on runResult leaves opts.sessionId undefined", async () => {
    const consumed = new Set<string>();
    const { reporter, completes } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-SID2", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "done" }],
    );
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.opts?.sessionId).toBeUndefined();
  });

  test("a [silent]-marker dispatch forwards runResult.sessionId to skipRun's opts", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-SID3", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result: "Nothing to do here.\n[silent]",
          sessionId: "session-skipped-1",
        },
      ],
    );
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0]?.opts?.sessionId).toBe("session-skipped-1");
  });

  test("a [silent]-marker dispatch with no sessionId on runResult leaves skipRun's opts.sessionId undefined", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-SID4", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "Nothing to do here.\n[silent]" }],
    );
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0]?.opts?.sessionId).toBeUndefined();
  });

  test("a failed dispatch throwing a ClaudeRunError forwards err.sessionId to completeRun's opts", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-SID5", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-SID5");
      throw new ClaudeRunError(
        "claude run failed",
        500,
        "boom",
        "session-failed-run-error",
      );
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    // Resolves cleanly — the throw is caught per-item in the drain loop
    // (throw isolation), not propagated.
    await loop([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("failed");
    expect(completes[0]?.opts?.sessionId).toBe("session-failed-run-error");
  });

  test("a failed dispatch throwing a ClaudeTimeoutError forwards err.sessionId to completeRun's opts", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-SID6", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-SID6");
      throw new ClaudeTimeoutError(
        600_000,
        "ceiling",
        undefined,
        "session-failed-timeout",
      );
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("failed");
    expect(completes[0]?.opts?.sessionId).toBe("session-failed-timeout");
  });

  // ─── VITALS-OS-46: ceiling-reason ClaudeTimeoutError Sentry downgrade ────

  test("a dispatch throwing a ceiling-reason ClaudeTimeoutError reports via captureMessage, not captureException", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-CEIL1", "2026-01-01T00:00:00Z")];
    const { reporter } = makeRecordingReporter();
    const {
      client: sentryClient,
      captured,
      capturedMessages,
    } = makeFakeSentryClient();
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-CEIL1");
      throw new ClaudeTimeoutError(3_600_000, "ceiling");
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
      sentryClient,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(captured).toHaveLength(0);
    expect(capturedMessages).toHaveLength(1);
    expect(capturedMessages[0]).toContain("3600s");
  });

  test("a dispatch throwing an idle-reason ClaudeTimeoutError still reports via captureException", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-CEIL2", "2026-01-01T00:00:00Z")];
    const { reporter } = makeRecordingReporter();
    const {
      client: sentryClient,
      captured,
      capturedMessages,
    } = makeFakeSentryClient();
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-CEIL2");
      throw new ClaudeTimeoutError(1_500_000, "idle");
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
      sentryClient,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(capturedMessages).toHaveLength(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.err).toBeInstanceOf(ClaudeTimeoutError);
  });

  test("a failed dispatch throwing an error with no sessionId leaves opts.sessionId undefined", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-SID7", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-SID7");
      throw new Error("plain failure, no session id");
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("failed");
    expect(completes[0]?.opts?.sessionId).toBeUndefined();
  });

  // ─── Dispatch-error skip tracking (PHS-3.3) ─────────────────────────────────

  test("a thrown runner error calls recordSkip with DISPATCH_ERROR_SKIP_REASON, not resetSkip, and still reports failed", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-ERR1", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls, resetCalls } =
      makeRecordingSkipTracker();
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-ERR1");
      throw new Error("runner crashed");
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(completes[0]?.outcome).toBe("failed");
    expect(recordCalls).toEqual([
      {
        itemType: "task",
        recordId: "SWC-ERR1",
        reason: DISPATCH_ERROR_SKIP_REASON,
      },
    ]);
    expect(resetCalls).toEqual([]);
  });

  // ─── Work queue reporter tests (AWQ-1.3) ────────────────────────────────────

  test("workQueueReporter.reportSnapshot is called exactly once on an idle tick, with an empty items array — no dispatch occurs", async () => {
    const { reporter: workQueueReporter, snapshots } =
      makeRecordingWorkQueueReporter();
    const deps = makeDeps({ workQueueReporter });
    const loop = createLoopOrchestrator(deps);

    await loop(ALL_PHASES_ON);

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].items).toEqual([]);
  });

  test("workQueueReporter.reportSnapshot is called exactly once per tick with the full ranked candidate list for a single dispatching tick", async () => {
    const consumed = new Set<string>();
    const { reporter: workQueueReporter, snapshots } =
      makeRecordingWorkQueueReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      consumed,
      workQueueReporter,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    // One dispatching iteration (consumes the only candidate) + one final idle
    // iteration that ends the drain = 2 reportSnapshot calls total.
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0].items).toEqual(rankWorkItems(devTaskCandidates, []));
    expect(snapshots[1].items).toEqual([]);
  });

  test("workQueueReporter.reportSnapshot is called once per while-loop iteration across a multi-item drain, with decreasing candidate lists each time", async () => {
    const consumed = new Set<string>();
    const { reporter: workQueueReporter, snapshots } =
      makeRecordingWorkQueueReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-02T00:00:00Z")];
    const reviewCandidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", "review")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates, review: reviewCandidates },
      consumed,
    );
    const deps = makeDeps({
      devTaskCandidates,
      reviewCandidates,
      runner,
      consumed,
      workQueueReporter,
    });
    const loop = createLoopOrchestrator(deps);

    await loop(ALL_PHASES_ON);

    // 2 candidates drain over 2 dispatching iterations + 1 final idle
    // iteration = 3 reportSnapshot calls total, decreasing each time.
    expect(snapshots).toHaveLength(3);
    expect(snapshots[0].items).toHaveLength(2);
    expect(snapshots[0].items).toEqual(
      rankWorkItems(devTaskCandidates, reviewCandidates),
    );
    expect(snapshots[1].items).toHaveLength(1);
    expect(snapshots[2].items).toEqual([]);
  });

  test("reportSnapshot receives computedAt from the injected clock", async () => {
    const { reporter: workQueueReporter, snapshots } =
      makeRecordingWorkQueueReporter();
    const deps = makeDeps({ workQueueReporter });
    const loop = createLoopOrchestrator(deps);

    await loop(ALL_PHASES_ON);

    expect(snapshots[0].computedAt).toBe("2026-07-10T00:00:00.000Z");
  });

  test("a dispatch whose command reports [silent] is recorded as skipped, not completed", async () => {
    const consumed = new Set<string>();
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    // The command runs but reports [silent] — it was dispatched (selected) but
    // found nothing to do. The draining runner still consumes the candidate,
    // so the next collection pass returns nothing and the drain ends.
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "Nothing to do here.\n[silent]" }],
    );
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(creates.map((c) => c.phaseId)).toEqual(["shipwright-dev-task"]);
    expect(completes).toEqual([]);
    expect(skips.map((s) => s.phaseId)).toEqual(["shipwright-dev-task"]);

    // The skipped run still records which task-type item was dispatched.
    expect(
      creates.map((c) => ({ itemType: c.itemType, itemId: c.itemId })),
    ).toEqual([{ itemType: "task", itemId: "SWC-1.1" }]);
    expect(
      skips.map((s) => ({ itemType: s.itemType, itemId: s.itemId })),
    ).toEqual([{ itemType: "task", itemId: "SWC-1.1" }]);
  });

  // ─── Skip/reset tracking tests (SKT-2.1) ────────────────────────────────────

  test("a [silent]-marker dispatch for a task item calls recordSkip('task', <task-id>) after skipRun", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls, resetCalls } =
      makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "Nothing to do here.\n[silent]" }],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    // skipRun was called (proves ordering context) before recordSkip fires.
    expect(skips).toHaveLength(1);
    expect(recordCalls).toEqual([
      { itemType: "task", recordId: "SWC-1.1", reason: "command:no-work" },
    ]);
    expect(resetCalls).toEqual([]);
  });

  test("a [silent]-marker dispatch for a PR item calls recordSkip('pr', <record-id>) — NOT the display id", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls, resetCalls } =
      makeRecordingSkipTracker();
    const reviewCandidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", "review")];
    const { runner } = makeDrainingRunner(
      { review: reviewCandidates },
      consumed,
      [{ result: "Nothing to do here.\n[silent]" }],
    );
    const deps = makeDeps({
      reviewCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
      // The claimed record's id (a CUID) differs from the candidate's
      // human-readable display id ("acme/x#9") — recordSkip must receive the
      // CUID, never the display id.
      claimPr: async (candidate: WorkPrCandidate) => ({
        id: "pr-record-cuid-xyz",
        commitSha: candidate.commitSha,
      }),
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-review", true)]);

    expect(skips).toHaveLength(1);
    expect(recordCalls).toEqual([
      {
        itemType: "pr",
        recordId: "pr-record-cuid-xyz",
        reason: "command:no-work",
      },
    ]);
    expect(resetCalls).toEqual([]);
  });

  describe("SLS-1.1 live-state [silent] patch dispatches", () => {
    const live = (
      over: Partial<PatchStateSnapshot> = {},
    ): PatchStateSnapshot => ({
      headSha: "aaaaaaa1",
      findingRefs: ["thread:T@1"],
      mergeDirty: false,
      ciFailing: false,
      ...over,
    });

    const sequencedProgress = (
      states: Array<{ reviewState?: string; commitSha?: string | null }>,
    ): LoopOrchestratorDeps["getPrProgress"] => {
      let i = 0;
      return async () => states[Math.min(i++, states.length - 1)];
    };

    const silentPatchRun = async (opts: {
      snapshots: Array<PatchStateSnapshot | null>;
      result?: string;
      getPrProgress?: LoopOrchestratorDeps["getPrProgress"];
    }) => {
      const consumed = new Set<string>();
      const { reporter, completes, skips } = makeRecordingReporter();
      const { recordSkip, resetSkip, recordCalls, resetCalls } =
        makeRecordingSkipTracker();
      const patchCandidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", "patch")];
      const { runner } = makeDrainingRunner(
        { patch: patchCandidates },
        consumed,
        [{ result: opts.result ?? "Updated branch.\n[silent]" }],
      );
      let i = 0;
      const deps = makeDeps({
        patchCandidates,
        runner,
        reporter,
        consumed,
        recordSkip,
        resetSkip,
        getPrProgress: opts.getPrProgress,
        patchOutcome: {
          snapshot: async () =>
            opts.snapshots[Math.min(i++, opts.snapshots.length - 1)],
          escalate: async () => {},
        },
        claimPr: async (c: WorkPrCandidate) => ({
          id: "pr-record-cuid-xyz",
          commitSha: c.commitSha,
        }),
      });
      await createLoopOrchestrator(deps)([job("shipwright-patch", true)]);
      return { completes, skips, recordCalls, resetCalls };
    };

    test("silent patch run whose live state moved is stored completed, not skipped", async () => {
      const { completes, skips } = await silentPatchRun({
        snapshots: [live(), live({ headSha: "bbbbbbb2" })],
      });
      expect(skips).toEqual([]);
      expect(completes).toHaveLength(1);
      expect(completes[0]?.outcome).toBe("completed");
    });

    test("silent patch run with identical live state is skipped command:no-work", async () => {
      const { completes, skips } = await silentPatchRun({
        snapshots: [live(), live()],
      });
      expect(completes).toEqual([]);
      expect(skips).toHaveLength(1);
      expect(skips[0]?.skipReason).toBe("command:no-work");
    });

    test("update-branch-style push (head changed, record fields unchanged) calls resetSkip", async () => {
      const { recordCalls, resetCalls } = await silentPatchRun({
        snapshots: [live(), live({ headSha: "bbbbbbb2" })],
        getPrProgress: async () => ({
          reviewState: "in_progress",
          reviewedCommitSha: null,
          commitSha: "a",
        }),
      });
      expect(recordCalls).toEqual([]);
      expect(resetCalls).toEqual([
        { itemType: "pr", recordId: "pr-record-cuid-xyz" },
      ]);
    });

    test("settled PR (nothing left to patch, same head) calls resetSkip", async () => {
      const { recordCalls, resetCalls } = await silentPatchRun({
        snapshots: [
          live({ mergeDirty: true, findingRefs: [] }),
          live({ findingRefs: [] }),
        ],
      });
      expect(recordCalls).toEqual([]);
      expect(resetCalls).toHaveLength(1);
    });

    test("identical live state calls recordSkip with the same reason as before, even if record fields moved", async () => {
      const { recordCalls, resetCalls } = await silentPatchRun({
        snapshots: [live(), live()],
        getPrProgress: sequencedProgress([
          { reviewState: "in_progress", commitSha: "a" },
          { reviewState: "posted", commitSha: "b" },
        ]),
      });
      expect(recordCalls).toEqual([
        {
          itemType: "pr",
          recordId: "pr-record-cuid-xyz",
          reason: "command:no-work",
        },
      ]);
      expect(resetCalls).toEqual([]);
    });

    test("an explicit [skip-reason:...] keeps advancing the streak despite a changed head", async () => {
      const reason = "patch:deferred:waiting-on-author:9";
      const { recordCalls, resetCalls } = await silentPatchRun({
        result: `Deferring.\n[skip-reason:${reason}]\n[silent]`,
        snapshots: [live(), live({ headSha: "bbbbbbb2" })],
      });
      expect(recordCalls).toEqual([
        { itemType: "pr", recordId: "pr-record-cuid-xyz", reason },
      ]);
      expect(resetCalls).toEqual([]);
    });

    test("SLS-1.2: no-op-at-dispatch marker with a changed head calls resetSkip", async () => {
      const { recordCalls, resetCalls } = await silentPatchRun({
        result:
          "Updated branch.\n[skip-reason:patch:deferred:no-op-at-dispatch:9]\n[silent]",
        snapshots: [live(), live({ headSha: "bbbbbbb2" })],
      });
      expect(recordCalls).toEqual([]);
      expect(resetCalls).toEqual([
        { itemType: "pr", recordId: "pr-record-cuid-xyz" },
      ]);
    });

    test("SLS-1.2: no-op-at-dispatch marker with identical live state records the marker reason", async () => {
      const reason = "patch:deferred:no-op-at-dispatch:9";
      const { recordCalls, resetCalls } = await silentPatchRun({
        result: `Nothing to do.\n[skip-reason:${reason}]\n[silent]`,
        snapshots: [live(), live()],
      });
      expect(recordCalls).toEqual([
        { itemType: "pr", recordId: "pr-record-cuid-xyz", reason },
      ]);
      expect(resetCalls).toEqual([]);
    });

    test("SLS-1.2: review marker dispatch still records the skip", async () => {
      const reason = "review:deferred:already-reviewed-at-head:9";
      const consumed = new Set<string>();
      const { reporter } = makeRecordingReporter();
      const { recordSkip, resetSkip, recordCalls, resetCalls } =
        makeRecordingSkipTracker();
      const reviewCandidates = [
        pr("acme/x#9", "2026-01-01T00:00:00Z", "review"),
      ];
      const { runner } = makeDrainingRunner(
        { review: reviewCandidates },
        consumed,
        [{ result: `Deferring.\n[skip-reason:${reason}]\n[silent]` }],
      );
      const deps = makeDeps({
        reviewCandidates,
        runner,
        reporter,
        consumed,
        recordSkip,
        resetSkip,
        claimPr: async (c: WorkPrCandidate) => ({
          id: "pr-record-cuid-xyz",
          commitSha: c.commitSha,
        }),
      });
      await createLoopOrchestrator(deps)([job("shipwright-review", true)]);
      expect(recordCalls).toEqual([
        { itemType: "pr", recordId: "pr-record-cuid-xyz", reason },
      ]);
      expect(resetCalls).toEqual([]);
    });

    test("unreadable live state falls back to the PR record fields", async () => {
      const { recordCalls, resetCalls } = await silentPatchRun({
        snapshots: [null],
        getPrProgress: sequencedProgress([
          { reviewState: "in_progress", commitSha: "a" },
          { reviewState: "in_progress", commitSha: "b" },
        ]),
      });
      expect(recordCalls).toEqual([]);
      expect(resetCalls).toHaveLength(1);
    });
  });

  describe("PSL-2.1 progress-aware [silent] PR dispatches", () => {
    const silentPrRun = async (opts: {
      getPrProgress?: LoopOrchestratorDeps["getPrProgress"];
      itemType?: "pr" | "task";
      result?: string;
      gateRecorder?: LoopOrchestratorDeps["gateRecorder"];
    }) => {
      const consumed = new Set<string>();
      const { reporter, skips, completes } = makeRecordingReporter();
      const { recordSkip, resetSkip, recordCalls, resetCalls } =
        makeRecordingSkipTracker();
      const reviewCandidates = [
        pr("acme/x#9", "2026-01-01T00:00:00Z", "review"),
      ];
      const { runner } = makeDrainingRunner(
        { review: reviewCandidates },
        consumed,
        [{ result: opts.result ?? "Posted review.\n[silent]" }],
      );
      const deps = makeDeps({
        reviewCandidates,
        runner,
        reporter,
        consumed,
        recordSkip,
        resetSkip,
        getPrProgress: opts.getPrProgress,
        gateRecorder: opts.gateRecorder,
        claimPr: async (c: WorkPrCandidate) => ({
          id: "pr-record-cuid-xyz",
          commitSha: c.commitSha,
        }),
      });
      await createLoopOrchestrator(deps)([job("shipwright-review", true)]);
      return { skips, completes, recordCalls, resetCalls };
    };

    const sequencedGetPrState = (
      states: Array<
        | {
            reviewState?: string;
            reviewedCommitSha?: string | null;
            commitSha?: string | null;
          }
        | Error
      >,
    ): LoopOrchestratorDeps["getPrProgress"] => {
      let i = 0;
      return async () => {
        const next = states[Math.min(i++, states.length - 1)];
        if (next instanceof Error) throw next;
        return next;
      };
    };

    // The "before" snapshot is taken after claimPr, so it models the claimed
    // record (reviewState=in_progress); "after" models a real review post.
    test("claimed in_progress -> posted (no skip-reason) calls resetSkip (not recordSkip) and is stored completed", async () => {
      const { skips, completes, recordCalls, resetCalls } = await silentPrRun({
        getPrProgress: sequencedGetPrState([
          {
            reviewState: "in_progress",
            reviewedCommitSha: null,
            commitSha: "a",
          },
          { reviewState: "posted", reviewedCommitSha: "a", commitSha: "a" },
        ]),
      });
      // A silent run that moved the PR is stored completed, not skipped.
      expect(skips).toEqual([]);
      expect(completes).toHaveLength(1);
      expect(recordCalls).toEqual([]);
      expect(resetCalls).toEqual([
        { itemType: "pr", recordId: "pr-record-cuid-xyz" },
      ]);
    });

    test("silent review that moved the PR with no skip-reason is stored completed, not skipped", async () => {
      const { skips, completes, recordCalls, resetCalls } = await silentPrRun({
        getPrProgress: sequencedGetPrState([
          {
            reviewState: "in_progress",
            reviewedCommitSha: null,
            commitSha: "a",
          },
          { reviewState: "posted", reviewedCommitSha: "a", commitSha: "a" },
        ]),
      });
      expect(skips).toEqual([]);
      expect(completes).toHaveLength(1);
      expect(completes[0]?.outcome).toBe("completed");
      expect(recordCalls).toEqual([]);
      expect(resetCalls).toHaveLength(1);
    });

    test("silent review with no progress is still skipped command:no-work", async () => {
      const { skips, completes } = await silentPrRun({
        getPrProgress: sequencedGetPrState([
          { reviewState: "pending", reviewedCommitSha: null, commitSha: "a" },
        ]),
      });
      expect(completes).toEqual([]);
      expect(skips).toHaveLength(1);
      expect(skips[0]?.skipReason).toBe("command:no-work");
    });

    test("silent review with a skip-reason stays skipped with that reason even if the PR moved", async () => {
      const reason = "review:deferred:unresolved-human-feedback:9";
      const { skips, completes } = await silentPrRun({
        result: `Deferring.\n[skip-reason:${reason}]\n[silent]`,
        getPrProgress: sequencedGetPrState([
          {
            reviewState: "in_progress",
            reviewedCommitSha: null,
            commitSha: "a",
          },
          { reviewState: "posted", reviewedCommitSha: "a", commitSha: "a" },
        ]),
      });
      expect(completes).toEqual([]);
      expect(skips[0]?.skipReason).toBe(reason);
    });

    test("progress read failure keeps today's behaviour: skipped command:no-work", async () => {
      const { skips, completes } = await silentPrRun({
        getPrProgress: sequencedGetPrState([
          { reviewState: "in_progress", commitSha: "a" },
          new Error("boom"),
        ]),
      });
      expect(completes).toEqual([]);
      expect(skips[0]?.skipReason).toBe("command:no-work");
    });

    test("the gate recorder is told a silent run made progress, and only then", async () => {
      const seen: Array<boolean | undefined> = [];
      const gateRecorder: LoopOrchestratorDeps["gateRecorder"] = async (
        run,
      ) => {
        seen.push(run.madeProgress);
      };
      await silentPrRun({
        gateRecorder,
        getPrProgress: sequencedGetPrState([
          { reviewState: "in_progress", commitSha: "a" },
          { reviewState: "posted", reviewedCommitSha: "a", commitSha: "a" },
        ]),
      });
      await silentPrRun({
        gateRecorder,
        getPrProgress: sequencedGetPrState([
          { reviewState: "pending", commitSha: "a" },
        ]),
      });
      expect(seen).toEqual([true, false]);
    });

    test("changed commitSha alone counts as progress", async () => {
      const { recordCalls, resetCalls } = await silentPrRun({
        getPrProgress: sequencedGetPrState([
          { reviewState: "pending", commitSha: "a" },
          { reviewState: "pending", commitSha: "b" },
        ]),
      });
      expect(recordCalls).toEqual([]);
      expect(resetCalls).toHaveLength(1);
    });

    test("claimed in_progress -> posted ending [silent] with a skip-reason defer still calls recordSkip", async () => {
      // Models review.md's unresolved-human-feedback defer: it PATCHes
      // reviewState=posted + reviewedCommitSha away from the claimed baseline
      // but is a deliberate no-op that must keep advancing the SRB-1.1 streak.
      const reason = "review:deferred:unresolved-human-feedback:9";
      const { skips, recordCalls, resetCalls } = await silentPrRun({
        result: `Deferring.\n[skip-reason:${reason}]\n[silent]`,
        getPrProgress: sequencedGetPrState([
          {
            reviewState: "in_progress",
            reviewedCommitSha: null,
            commitSha: "a",
          },
          { reviewState: "posted", reviewedCommitSha: "a", commitSha: "a" },
        ]),
      });
      expect(skips).toHaveLength(1);
      expect(recordCalls).toEqual([
        { itemType: "pr", recordId: "pr-record-cuid-xyz", reason },
      ]);
      expect(resetCalls).toEqual([]);
    });

    test("claimed in_progress -> released back to pending is not progress", async () => {
      // Models review.md's stale-head abort / failed-post release().
      const { recordCalls, resetCalls } = await silentPrRun({
        getPrProgress: sequencedGetPrState([
          { reviewState: "in_progress", commitSha: "a" },
          { reviewState: "pending", commitSha: "a" },
        ]),
      });
      expect(recordCalls).toHaveLength(1);
      expect(resetCalls).toEqual([]);
    });

    test("unchanged record calls recordSkip with the reason", async () => {
      const { recordCalls, resetCalls } = await silentPrRun({
        getPrProgress: sequencedGetPrState([
          { reviewState: "pending", reviewedCommitSha: null, commitSha: "a" },
        ]),
      });
      expect(recordCalls).toEqual([
        {
          itemType: "pr",
          recordId: "pr-record-cuid-xyz",
          reason: "command:no-work",
        },
      ]);
      expect(resetCalls).toEqual([]);
    });

    test("snapshot read failure (before or after) fails closed to recordSkip", async () => {
      for (const states of [
        [new Error("boom")],
        [{ reviewState: "pending", commitSha: "a" }, new Error("boom")],
      ]) {
        const { recordCalls, resetCalls } = await silentPrRun({
          getPrProgress: sequencedGetPrState(states),
        });
        expect(recordCalls).toHaveLength(1);
        expect(resetCalls).toEqual([]);
      }
    });

    test("a [silent] task dispatch never snapshots and calls recordSkip", async () => {
      let reads = 0;
      const consumed = new Set<string>();
      const { reporter } = makeRecordingReporter();
      const { recordSkip, resetSkip, recordCalls, resetCalls } =
        makeRecordingSkipTracker();
      const devTaskCandidates = [task("T-1", "2026-01-01T00:00:00Z")];
      const { runner } = makeDrainingRunner(
        { devTask: devTaskCandidates },
        consumed,
        [{ result: "Nothing.\n[silent]" }],
      );
      const deps = makeDeps({
        devTaskCandidates,
        runner,
        reporter,
        consumed,
        recordSkip,
        resetSkip,
        getPrProgress: async () => {
          reads++;
          return { reviewState: "x" };
        },
      });
      await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);
      expect(reads).toBe(0);
      expect(recordCalls).toHaveLength(1);
      expect(resetCalls).toEqual([]);
    });
  });

  describe("dev-task no-progress detection", () => {
    type Snap = {
      status: string;
      pr: number | null;
      branch: string | null;
      claimedBy: string | null;
    };
    const base: Snap = {
      status: "in_progress",
      pr: null,
      branch: "feat/x",
      claimedBy: "agent-1",
    };

    // Unchanged but no longer held by this dispatch: the reaper won't count
    // it, so the dispatch records the no-progress reason itself.
    const released: Snap = { ...base, status: "pending", claimedBy: null };

    async function run(opts: {
      snapshots: Array<Snap | null | Error>;
      resume?: boolean;
      agentId?: string;
    }) {
      const consumed = new Set<string>();
      const { reporter } = makeRecordingReporter();
      const { recordSkip, resetSkip, recordCalls, resetCalls } =
        makeRecordingSkipTracker();
      const devTaskCandidates = [task("NP-1.1", "2026-01-01T00:00:00Z")];
      const { runner } = makeDrainingRunner(
        { devTask: devTaskCandidates },
        consumed,
      );
      let i = 0;
      let stateCalls = 0;
      const deps = makeDeps({
        devTaskCandidates,
        runner,
        reporter,
        consumed,
        recordSkip,
        resetSkip,
        getTaskProgress: async () => {
          const s = opts.snapshots[i++] ?? null;
          if (s instanceof Error) throw s;
          return s;
        },
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        // Resume once (still in_progress, ours), then stop.
        ...(opts.resume
          ? {
              agentId: "agent-1",
              getTaskState: async () =>
                ++stateCalls === 1
                  ? { status: "in_progress", claimedBy: "agent-1" }
                  : null,
            }
          : {}),
      });
      await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);
      return { recordCalls, resetCalls };
    }

    test.each([
      ["released", released, undefined],
      [
        "in_progress but held by another agent",
        { ...base, claimedBy: "agent-2" },
        "agent-1",
      ],
    ])(
      "unchanged %s task state records the no-progress reason, not resetSkip",
      async (_n, snap, agentId) => {
        const { recordCalls, resetCalls } = await run({
          snapshots: [snap, { ...snap }],
          agentId,
        });
        expect(recordCalls).toEqual([
          {
            itemType: "task",
            recordId: "NP-1.1",
            reason: NO_PROGRESS_SKIP_REASON,
          },
        ]);
        expect(resetCalls).toEqual([]);
      },
    );

    test.each([
      ["with agentId configured", "agent-1"],
      ["with no agentId (any claim)", undefined],
    ])(
      "unchanged state still in_progress and claimed by this agent records nothing (%s) — the reaper counts it",
      async (_n, agentId) => {
        const { recordCalls, resetCalls } = await run({
          snapshots: [base, { ...base }],
          agentId,
        });
        expect(recordCalls).toEqual([]);
        expect(resetCalls).toEqual([]);
      },
    );

    test.each([
      ["status", { status: "pr_open" }],
      ["pr", { pr: 12 }],
      ["branch", { branch: "feat/y" }],
      ["claimedBy", { claimedBy: null }],
    ])("a changed %s takes resetSkip", async (_n, change) => {
      const { recordCalls, resetCalls } = await run({
        snapshots: [base, { ...base, ...change }],
      });
      expect(resetCalls).toEqual([{ itemType: "task", recordId: "NP-1.1" }]);
      expect(recordCalls).toEqual([]);
    });

    test("with an auto-resume, unchanged released state still counts exactly once", async () => {
      const { recordCalls, resetCalls } = await run({
        snapshots: [released, { ...released }],
        resume: true,
      });
      expect(recordCalls).toHaveLength(1);
      expect(recordCalls[0]?.reason).toBe(NO_PROGRESS_SKIP_REASON);
      expect(resetCalls).toEqual([]);
    });

    test("with an auto-resume, a change across the whole dispatch takes resetSkip once", async () => {
      const { recordCalls, resetCalls } = await run({
        snapshots: [base, { ...base, pr: 7, status: "pr_open" }],
        resume: true,
      });
      expect(resetCalls).toHaveLength(1);
      expect(recordCalls).toEqual([]);
    });

    test("an unreadable snapshot fails closed to resetSkip", async () => {
      const a = await run({ snapshots: [base, null] });
      expect(a.resetCalls).toHaveLength(1);
      const b = await run({ snapshots: [new Error("503"), base] });
      expect(b.resetCalls).toHaveLength(1);
      expect(b.recordCalls).toEqual([]);
    });
  });

  test("a completed task dispatch with no progress probe wired fails closed to resetSkip('task', <task-id>)", async () => {
    const consumed = new Set<string>();
    const { reporter, completes } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls, resetCalls } =
      makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(resetCalls).toEqual([{ itemType: "task", recordId: "SWC-1.1" }]);
    expect(recordCalls).toEqual([]);
  });

  test("a normal completed PR dispatch calls resetSkip('pr', <record-id>), not recordSkip — record id, not display id", async () => {
    const consumed = new Set<string>();
    const { reporter, completes } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls, resetCalls } =
      makeRecordingSkipTracker();
    const patchCandidates = [pr("acme/x#5", "2026-01-01T00:00:00Z", "patch")];
    const { runner } = makeDrainingRunner({ patch: patchCandidates }, consumed);
    const deps = makeDeps({
      patchCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
      claimPr: async (candidate: WorkPrCandidate) => ({
        id: "pr-record-cuid-abc",
        commitSha: candidate.commitSha,
      }),
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-patch", true)]);

    expect(completes).toHaveLength(1);
    expect(resetCalls).toEqual([
      { itemType: "pr", recordId: "pr-record-cuid-abc" },
    ]);
    expect(recordCalls).toEqual([]);
  });

  test("claimPr is invoked with the full WorkPrCandidate, including authorLogin/headRefName/title (POM-1.2)", async () => {
    const consumed = new Set<string>();
    const { reporter } = makeRecordingReporter();
    const reviewCandidates = [
      pr("acme/x#9", "2026-01-01T00:00:00Z", "review", {
        authorLogin: "octocat",
        headRefName: "feat/some-branch",
        title: "Add the origin metrics dimension",
      }),
    ];
    const { runner } = makeDrainingRunner(
      { review: reviewCandidates },
      consumed,
    );
    const claimPrCalls: WorkPrCandidate[] = [];
    const deps = makeDeps({
      reviewCandidates,
      runner,
      reporter,
      consumed,
      claimPr: async (candidate: WorkPrCandidate) => {
        claimPrCalls.push(candidate);
        return { id: "pr-record-cuid-xyz", commitSha: candidate.commitSha };
      },
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-review", true)]);

    expect(claimPrCalls).toHaveLength(1);
    expect(claimPrCalls[0]?.authorLogin).toBe("octocat");
    expect(claimPrCalls[0]?.headRefName).toBe("feat/some-branch");
    expect(claimPrCalls[0]?.title).toBe("Add the origin metrics dimension");
  });

  test("recordSkip/resetSkip errors don't propagate or abort the tick — the drain still proceeds", async () => {
    const consumed = new Set<string>();
    const { reporter } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker({
      recordSkip: async () => {
        throw new Error("task-store 500");
      },
    });
    // Two dev-task candidates: the older one dispatches [silent] (triggers
    // the rejecting recordSkip), the younger one must still drain normally
    // afterward — proving a recordSkip rejection doesn't abort the tick.
    const devTaskCandidates = [
      task("SWC-OLD", "2026-01-01T00:00:00Z"),
      task("SWC-NEW", "2026-01-02T00:00:00Z"),
    ];
    const { runner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "Nothing to do here.\n[silent]" }, { result: "done" }],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await expect(
      loop([job("shipwright-dev-task", true)]),
    ).resolves.toBeUndefined();

    expect(recordCalls).toEqual([
      { itemType: "task", recordId: "SWC-OLD", reason: "command:no-work" },
    ]);
    expectDispatchedCommands(messages, [
      "/shipwright:dev-task SWC-OLD",
      "/shipwright:dev-task SWC-NEW",
    ]);
  });

  test("skipRun on the [silent] path is called with buildTokenPayload(usage, modelUsage) instead of undefined", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result: "Nothing to do here.\n[silent]",
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 10,
          },
          modelUsage: {
            "claude-sonnet-4-5": {
              inputTokens: 100,
              outputTokens: 50,
              cacheReadInputTokens: 20,
              cacheCreationInputTokens: 10,
              costUSD: 0.01,
              webSearchRequests: 0,
              contextWindow: 200000,
            },
          },
        },
      ],
    );
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].opts).toBeDefined();
    expect(skips[0].opts?.inputTokens).toBe(100);
    expect(skips[0].opts?.outputTokens).toBe(50);
    expect(skips[0].opts?.cacheReadTokens).toBe(20);
    expect(skips[0].opts?.cacheCreationTokens).toBe(10);
    expect(skips[0].opts?.modelBreakdown).toEqual([
      {
        model: "claude-sonnet-4-5",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 20,
        cacheCreationTokens: 10,
        costUsd: 0.01,
      },
    ]);
  });

  // ─── skip-reason marker (DBV-1.1) ────────────────────────────────────────

  test("when the dispatch result carries both [silent] and [skip-reason:X], skipRun is called with X as the reason", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result:
            "Bundle gate blocked.\n[skip-reason:merge:bundle-incomplete:feat/x]\n[silent]",
        },
      ],
    );
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe("merge:bundle-incomplete:feat/x");
  });

  test("when only [silent] is present (no skip-reason marker), skipRun is called with 'command:no-work' as before", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "Nothing to do here.\n[silent]" }],
    );
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe("command:no-work");
  });

  // ─── skip-reason exemption removed — every category now counts (SRB-1.1) ──
  //
  // The isDeferredCategory/isSameBranchSiblingBusy exemption block (formerly
  // BBE-1.2/STD-1.1) is gone: loop-orchestrator.ts now passes every parsed
  // skip-reason through to recordSkip() unconditionally, and the task-store's
  // reason-aware streak (SRB-1.1's recordSkip(id, reason)) is what prevents a
  // false auto-block — a legitimate defer that changes reason each tick
  // resets the streak instead of accumulating, while a genuinely stuck task
  // repeating the identical reason three times in a row correctly blocks.
  // These tests assert recordSkip now fires (with the parsed reason) for
  // every case the old exemption used to suppress.

  test("a [skip-reason:dev-task:deferred:same-branch-sibling-busy:feat/x] dispatch calls skipRun AND recordSkip with the parsed reason", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result:
            "Deferring to same-branch sibling.\n[skip-reason:dev-task:deferred:same-branch-sibling-busy:feat/x]\n[silent]",
        },
      ],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe(
      "dev-task:deferred:same-branch-sibling-busy:feat/x",
    );
    // recordSkip now fires with the same parsed reason text — no category is
    // exempt from the task-store's reason-aware skip-streak counting.
    expect(recordCalls).toEqual([
      {
        itemType: "task",
        recordId: "SWC-1.1",
        reason: "dev-task:deferred:same-branch-sibling-busy:feat/x",
      },
    ]);
  });

  test("a [skip-reason:review:reviewer-failed:{subagent_type}:{pr}] silent run is recorded as a skip (skipRun AND recordSkip) with the parsed reason", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const reason = "review:reviewer-failed:acme:custom-reviewer:42";
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result: `Reviewer acme:custom-reviewer failed after retry.\n[skip-reason:${reason}]\n[silent]`,
        },
      ],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe(reason);
    expect(recordCalls).toEqual([
      { itemType: "task", recordId: "SWC-1.1", reason },
    ]);
  });

  test("a [skip-reason:dev-task:same-branch-sibling-busy:feat/x] (old pre-rename marker) dispatch calls skipRun AND recordSkip with the parsed reason", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result:
            "Deferring to same-branch sibling.\n[skip-reason:dev-task:same-branch-sibling-busy:feat/x]\n[silent]",
        },
      ],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe(
      "dev-task:same-branch-sibling-busy:feat/x",
    );
    // The old pre-rename marker (no 'deferred' segment) used to have its own
    // explicit backward-compat exemption check — that's gone too, so this
    // now counts identically to every other skip-reason.
    expect(recordCalls).toEqual([
      {
        itemType: "task",
        recordId: "SWC-1.1",
        reason: "dev-task:same-branch-sibling-busy:feat/x",
      },
    ]);
  });

  test("a [skip-reason:review:deferred:unresolved-human-feedback:123] dispatch calls skipRun AND recordSkip with the parsed reason (STD-1.4)", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result:
            "Unresolved human feedback on PR.\n[skip-reason:review:deferred:unresolved-human-feedback:123]\n[silent]",
        },
      ],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe(
      "review:deferred:unresolved-human-feedback:123",
    );
    expect(recordCalls).toEqual([
      {
        itemType: "task",
        recordId: "SWC-1.1",
        reason: "review:deferred:unresolved-human-feedback:123",
      },
    ]);
  });

  test("a [skip-reason:merge:bundle-incomplete:feat/x] dispatch calls recordSkip with the parsed reason", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result:
            "Bundle gate blocked.\n[skip-reason:merge:bundle-incomplete:feat/x]\n[silent]",
        },
      ],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe("merge:bundle-incomplete:feat/x");
    expect(recordCalls).toEqual([
      {
        itemType: "task",
        recordId: "SWC-1.1",
        reason: "merge:bundle-incomplete:feat/x",
      },
    ]);
  });

  test("a [skip-reason:command:deferred:some-reason] dispatch calls recordSkip with the parsed reason", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result:
            "Deferring for now.\n[skip-reason:command:deferred:some-reason]\n[silent]",
        },
      ],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe("command:deferred:some-reason");
    expect(recordCalls).toEqual([
      {
        itemType: "task",
        recordId: "SWC-1.1",
        reason: "command:deferred:some-reason",
      },
    ]);
  });

  test("a [skip-reason:command:not-deferred:some-reason] dispatch calls recordSkip with the parsed reason", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [
        {
          result:
            "Not a real defer.\n[skip-reason:command:not-deferred:some-reason]\n[silent]",
        },
      ],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe("command:not-deferred:some-reason");
    expect(recordCalls).toEqual([
      {
        itemType: "task",
        recordId: "SWC-1.1",
        reason: "command:not-deferred:some-reason",
      },
    ]);
  });

  test("a plain [silent] with no skip-reason marker (command:no-work fallback) calls recordSkip with that fallback as reason", async () => {
    const consumed = new Set<string>();
    const { reporter, skips } = makeRecordingReporter();
    const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "Nothing to do here.\n[silent]" }],
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      recordSkip,
      resetSkip,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0].skipReason).toBe("command:no-work");
    expect(recordCalls).toEqual([
      { itemType: "task", recordId: "SWC-1.1", reason: "command:no-work" },
    ]);
  });

  // ─── Regression (SRB-1.1): the counting path itself, independent of BBE-1.1's dispatch-side protection ──
  //
  // BBE-1.1 already prevents the automated loop from ever redispatching a
  // busy same-branch sibling (ready.ts excludes it from candidacy), so in
  // production this specific scenario can't actually recur 3 ticks running
  // against a live task-store. This test guards the OTHER half: if it ever
  // did recur (e.g. a stale candidate snapshot, or a future regression in
  // the dispatch-side protection), the now-unconditional recordSkip call
  // must still correctly feed the counting path with a stable, matching
  // reason each time — proving the removed exemption doesn't quietly leave
  // some other suppression in its place.

  test("a same-branch-sibling-busy defer recurring 3x with an identical reason calls recordSkip 3 times with that reason, unsuppressed (guards the counting path independent of BBE-1.1)", async () => {
    const marker =
      "Deferring to same-branch sibling.\n[skip-reason:dev-task:deferred:same-branch-sibling-busy:feat/x]\n[silent]";

    for (let tick = 1; tick <= 3; tick++) {
      const consumed = new Set<string>();
      const { reporter, skips } = makeRecordingReporter();
      const { recordSkip, resetSkip, recordCalls } = makeRecordingSkipTracker();
      const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
      const { runner } = makeDrainingRunner(
        { devTask: devTaskCandidates },
        consumed,
        [{ result: marker }],
      );
      const deps = makeDeps({
        devTaskCandidates,
        runner,
        reporter,
        consumed,
        recordSkip,
        resetSkip,
      });
      const loop = createLoopOrchestrator(deps);

      await loop([job("shipwright-dev-task", true)]);

      expect(skips).toHaveLength(1);
      // Every one of the 3 ticks calls recordSkip with the identical reason —
      // none of them is suppressed the way the old exemption used to
      // suppress all 3. (The task-store's own recordSkip(id, reason) — unit-
      // and integration-tested in task-store/src/skip-tracking.integration.test.ts
      // and task-store/src/task-service.unit.test.ts — is what turns 3
      // same-reason calls into an auto-block; this test only guards that the
      // loop orchestrator actually places all 3 calls.)
      expect(recordCalls).toEqual([
        {
          itemType: "task",
          recordId: "SWC-1.1",
          reason: "dev-task:deferred:same-branch-sibling-busy:feat/x",
        },
      ]);
    }
  });

  test("a runner throw during dispatch reports a failed run, is caught, and does not abort the tick", async () => {
    const consumed = new Set<string>();
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const runner = async (message: string) => {
      // Marks the item consumed the same way a successful pre-claim would in
      // production (the task store record is already claimed, so it drops
      // out of the next candidate collection) — isolates this test from the
      // throw-isolation fix under test, rather than looping forever on a
      // pool stub that keeps re-offering the same never-consumed item.
      consumed.add("SWC-1.1");
      throw new Error(`claude run failed for ${message}`);
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    // The tick resolves cleanly — a runner throw during dispatch is caught
    // per-item and does not propagate out of the drain loop.
    await loop([job("shipwright-dev-task", true)]);

    // The run was created and then completed with outcome "failed" — never
    // silently dropped, even though the error itself was swallowed.
    expect(creates.map((c) => c.phaseId)).toEqual(["shipwright-dev-task"]);
    expect(completes).toHaveLength(1);
    expect(completes[0]).toMatchObject({
      cronId: "shipwright-loop",
      runId: "run-1",
      outcome: "failed",
      phaseId: "shipwright-dev-task",
      itemType: "task",
      itemId: "SWC-1.1",
    });
    expect(completes[0]?.opts?.error).toStartWith("claude run failed for ");
    // No sessionId available (plain Error, not a ClaudeRunError/ClaudeTimeoutError).
    expect(completes[0]?.opts?.sessionId).toBeUndefined();
    expect(skips).toEqual([]);

    // The SAME closure's busy flag is released — a subsequent tick on it is
    // not blocked (all phases disabled here, so it just no-ops on candidates).
    await loop([job("shipwright-dev-task", false)]);
    expect(creates.map((c) => c.phaseId)).toEqual(["shipwright-dev-task"]);
  });

  test("a streamIncomplete:true result during dispatch reports a failed run, is caught, and does not abort the tick (CSU-1.1 regression)", async () => {
    const consumed = new Set<string>();
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-1.1");
      return { result: "", streamIncomplete: true };
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    // Resolves cleanly — see the throw-isolation test above.
    await loop([job("shipwright-dev-task", true)]);

    // A clean-exit-but-truncated stream must NOT be recorded as a completed
    // dispatch — it should surface as a failed run, same as a thrown error.
    expect(creates.map((c) => c.phaseId)).toEqual(["shipwright-dev-task"]);
    expect(completes).toEqual([
      {
        cronId: "shipwright-loop",
        runId: "run-1",
        outcome: "failed",
        opts: {
          error: "claude stream ended without a terminal result event",
          // The synthesized ClaudeRunError carries runResult.sessionId, which
          // is undefined here (the streamIncomplete result set none).
          sessionId: undefined,
        },
        phaseId: "shipwright-dev-task",
        itemType: "task",
        itemId: "SWC-1.1",
      },
    ]);
    expect(skips).toEqual([]);
  });

  test("releases the busy flag even when a dispatch throws", async () => {
    // CBD-2.3: a thrown dispatch is caught and isolated per-item — the tick
    // that hits it resolves normally rather than rejecting. This test's
    // purpose is narrowed to confirm the busy flag still comes back false
    // afterward (it always did, via the finally block), now via the
    // isolate-and-continue path rather than a propagated rejection.
    //
    // `consumed` models "no longer qualifies" — claimTask adds the id on a
    // successful claim, since in production a claimed task stops appearing
    // in the next getDevTaskCandidates() ready-query even though the
    // subsequent dispatch() call went on to throw.
    const consumed = new Set<string>();
    let firstCall = true;
    const deps = makeDeps({
      devTaskCandidates: [task("SWC-1.1", "2026-01-01T00:00:00Z")],
      consumed,
      claimTask: consumingClaimTask(consumed),
      runner: async () => {
        if (firstCall) {
          firstCall = false;
          throw new Error("boom");
        }
        return { result: "done" };
      },
    });
    const loop = createLoopOrchestrator(deps);

    // First tick hits the throwing dispatch mid-drain but resolves normally.
    await loop([job("shipwright-dev-task", true)]);
    expect(firstCall).toBe(false);

    // A subsequent tick must NOT be blocked by a stuck busy flag.
    await loop([job("shipwright-dev-task", true)]);
  });

  test("empty jobs array dispatches nothing and reports nothing", async () => {
    const { reporter, creates } = makeRecordingReporter();
    const { runner, messages } = makeRunner();
    const deps = makeDeps({ reporter, runner });
    const loop = createLoopOrchestrator(deps);

    await loop([]);

    expect(messages).toEqual([]);
    expect(creates).toEqual([]);
  });

  test("tags dispatched messages with [Cron job: <loopCronId>] Current time: ... so they're excluded from session-merging", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("T-123", "2026-01-01T00:00:00Z")];
    const { runner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
    );
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      consumed,
      loopCronId: "shipwright-loop",
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toStartWith(
      "[Cron job: shipwright-loop] Current time:",
    );
    expect(messages[0]).toContain("/shipwright:dev-task T-123");
  });

  // ─── Spin detection tests ───────────────────────────────────────────────────────

  test("spin detection: console.warn fires on 3rd consecutive dispatch of same itemId", async () => {
    // Sequence: return T-SPIN three times, then nothing (to end drain)
    let callCount = 0;
    const deps = makeDeps({
      getDevTaskCandidates: async () => {
        callCount += 1;
        if (callCount <= 3) {
          return [task("T-SPIN", "2026-01-01T00:00:00Z")];
        }
        return [];
      },
    });
    const loop = createLoopOrchestrator(deps);

    const warnMessages = await withCapturedWarnings(async () => {
      await loop([job("shipwright-dev-task", true)]);
    });

    // Should have at least one spin detection warning
    const spinWarnings = warnMessages.filter(
      (msg) => msg.includes("repeated dispatch") || msg.includes("spin"),
    );
    expect(spinWarnings.length).toBeGreaterThan(0);
    // Verify it mentions the item id
    expect(spinWarnings[0]).toContain("T-SPIN");
  });

  test("spin detection: no warn on 1st or 2nd consecutive dispatch of same itemId", async () => {
    // Sequence: return T-SPIN-2 only twice, then nothing
    let callCount = 0;
    const deps = makeDeps({
      getDevTaskCandidates: async () => {
        callCount += 1;
        if (callCount <= 2) {
          return [task("T-SPIN-2", "2026-01-01T00:00:00Z")];
        }
        return [];
      },
    });
    const loop = createLoopOrchestrator(deps);

    const warnMessages = await withCapturedWarnings(async () => {
      await loop([job("shipwright-dev-task", true)]);
    });

    // Should have no spin detection warning (only 2 dispatches, threshold is 3)
    const spinWarnings = warnMessages.filter(
      (msg) => msg.includes("repeated dispatch") || msg.includes("spin"),
    );
    expect(spinWarnings).toHaveLength(0);
  });

  test("spin detection: counter resets when different itemId dispatched", async () => {
    // Sequence: T-A, T-A, T-B, T-A, T-A, nothing (stops drain)
    // After reset at T-B, we only have 2 more T-A's, so no spin warning
    let callCount = 0;
    const deps = makeDeps({
      getDevTaskCandidates: async () => {
        callCount += 1;
        if (callCount === 1 || callCount === 2) {
          return [task("T-A", "2026-01-01T00:00:00Z")];
        }
        if (callCount === 3) {
          return [task("T-B", "2026-01-02T00:00:00Z")];
        }
        if (callCount === 4 || callCount === 5) {
          return [task("T-A", "2026-01-01T00:00:00Z")];
        }
        return [];
      },
    });
    const loop = createLoopOrchestrator(deps);

    const warnMessages = await withCapturedWarnings(async () => {
      await loop([job("shipwright-dev-task", true)]);
    });

    // Pattern: T-A (1), T-A (2), T-B (reset to 1), T-A (1), T-A (2), end
    // No warning should fire (never reach 3 consecutively after reset)
    const spinWarnings = warnMessages.filter(
      (msg) => msg.includes("repeated dispatch") || msg.includes("spin"),
    );
    expect(spinWarnings).toHaveLength(0);
  });

  // ─── Empty-queue backoff tests (SKT-2.2) ────────────────────────────────────

  /** A Clock whose now() can be advanced between calls, for backoff tests. */
  function makeMutableClockForBackoff(initialIso: string): {
    clock: import("@app-vitals/agent-runtime/clock").Clock;
    advanceMs: (ms: number) => void;
  } {
    let current = new Date(initialIso);
    return {
      clock: { now: () => current },
      advanceMs: (ms: number) => {
        current = new Date(current.getTime() + ms);
      },
    };
  }

  /**
   * Sets the given env vars for the duration of `fn`, restoring each to its
   * prior value (or deleting it, if previously unset) afterward — even if
   * `fn` throws.
   */
  async function withEnvOverrides(
    overrides: Record<string, string>,
    fn: () => Promise<void>,
  ): Promise<void> {
    const originals = Object.fromEntries(
      Object.keys(overrides).map((name) => [name, process.env[name]]),
    );
    Object.assign(process.env, overrides);
    try {
      await fn();
    } finally {
      for (const [name, original] of Object.entries(originals)) {
        if (original === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = original;
        }
      }
    }
  }

  test("after SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS consecutive empty ticks, a subsequent tick within the backoff window performs zero candidate-collection calls", async () => {
    await withEnvOverrides(
      {
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS: "3",
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_MS: "300000",
      },
      async () => {
        const { clock } = makeMutableClockForBackoff("2026-01-01T00:00:00Z");
        const calls: string[] = [];
        const deps = { ...makeDeps({ calls }), clock };
        const loop = createLoopOrchestrator(deps);

        // 3 consecutive empty ticks — each collects candidates (empty pools).
        await loop(ALL_PHASES_ON);
        await loop(ALL_PHASES_ON);
        await loop(ALL_PHASES_ON);
        expect(calls.length).toBeGreaterThan(0);

        // Backoff should now be active — a 4th tick within the window must
        // perform zero candidate-collection calls.
        calls.length = 0;
        let skipped = false;
        await loop(ALL_PHASES_ON, () => {
          skipped = true;
        });
        expect(calls).toHaveLength(0);
        expect(skipped).toBe(true);
      },
    );
  });

  test("LTO-1.1: each genuinely-empty tick logs a distinguishable message including the consecutiveEmptyTicks count", async () => {
    await withEnvOverrides(
      {
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS: "3",
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_MS: "300000",
      },
      async () => {
        const { clock } = makeMutableClockForBackoff("2026-01-01T00:00:00Z");
        const deps = { ...makeDeps({}), clock };
        const loop = createLoopOrchestrator(deps);

        const logMessages = await withCapturedLogs(async () => {
          await loop(ALL_PHASES_ON);
        });

        const emptyLogs = logMessages.filter((msg) =>
          msg.toLowerCase().includes("empty"),
        );
        expect(emptyLogs.length).toBeGreaterThan(0);
        // Must surface the resulting consecutiveEmptyTicks count (1 after
        // the first genuinely-empty tick).
        expect(emptyLogs.some((msg) => msg.includes("1"))).toBe(true);
      },
    );
  });

  test("LTO-1.1: the backoff-active skip logs a distinguishable message including remaining time or the backoffUntil timestamp", async () => {
    await withEnvOverrides(
      {
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS: "3",
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_MS: "300000",
      },
      async () => {
        const { clock } = makeMutableClockForBackoff("2026-01-01T00:00:00Z");
        const deps = { ...makeDeps({}), clock };
        const loop = createLoopOrchestrator(deps);

        // 3 consecutive empty ticks arm backoff.
        await loop(ALL_PHASES_ON);
        await loop(ALL_PHASES_ON);
        await loop(ALL_PHASES_ON);

        // A 4th tick within the backoff window must log a distinguishable
        // "backoff active" message before returning, distinct from the
        // busy-flag and genuinely-empty messages.
        const logMessages = await withCapturedLogs(async () => {
          await loop(ALL_PHASES_ON);
        });

        expect(logMessages.length).toBeGreaterThan(0);
        const backoffLogs = logMessages.filter((msg) =>
          msg.toLowerCase().includes("backoff"),
        );
        expect(backoffLogs.length).toBeGreaterThan(0);
        // Must not be confusable with the busy-flag message.
        expect(
          backoffLogs.some((msg) => msg.toLowerCase().includes("busy")),
        ).toBe(false);
        // LPF-7.1: must include the active backoffUntil timestamp so an
        // operator can tell exactly when the window ends, not just that
        // backoff is active.
        const expectedBackoffUntil = new Date(
          clock.now().getTime() + 300000,
        ).toISOString();
        expect(
          backoffLogs.some((msg) => msg.includes(expectedBackoffUntil)),
        ).toBe(true);
      },
    );
  });

  test("LTO-1.1: backoff newly engaging logs a distinguishable message noting until when, only on the crossing tick", async () => {
    await withEnvOverrides(
      {
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS: "3",
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_MS: "300000",
      },
      async () => {
        const { clock } = makeMutableClockForBackoff("2026-01-01T00:00:00Z");
        const deps = { ...makeDeps({}), clock };
        const loop = createLoopOrchestrator(deps);

        // First two empty ticks: below threshold, backoff must not engage.
        const earlyLogs = await withCapturedLogs(async () => {
          await loop(ALL_PHASES_ON);
          await loop(ALL_PHASES_ON);
        });
        const earlyEngageLogs = earlyLogs.filter((msg) =>
          msg.toLowerCase().includes("engag"),
        );
        expect(earlyEngageLogs).toHaveLength(0);

        // Third empty tick crosses the threshold — backoff newly engages.
        const crossingLogs = await withCapturedLogs(async () => {
          await loop(ALL_PHASES_ON);
        });
        const engageLogs = crossingLogs.filter((msg) =>
          msg.toLowerCase().includes("engag"),
        );
        expect(engageLogs.length).toBeGreaterThan(0);

        // A subsequent tick inside the backoff window (the backoff-active
        // skip) must NOT repeat the "newly engaging" message — only the
        // crossing tick logs it.
        const subsequentLogs = await withCapturedLogs(async () => {
          await loop(ALL_PHASES_ON);
        });
        const repeatedEngageLogs = subsequentLogs.filter((msg) =>
          msg.toLowerCase().includes("engag"),
        );
        expect(repeatedEngageLogs).toHaveLength(0);
      },
    );
  });

  test("a tick that dispatches at least one item resets the empty-tick counter — a further empty tick alone does not trigger backoff", async () => {
    await withEnvOverrides(
      { SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS: "3" },
      async () => {
        const { clock } = makeMutableClockForBackoff("2026-01-01T00:00:00Z");
        const consumed = new Set<string>();
        const devTaskCandidates = [task("T-RESET", "2026-01-01T00:00:00Z")];
        const calls: string[] = [];
        const runner = async (
          _message: string,
          _onProgress?: ProgressCallback,
        ): Promise<ClaudeRunResult> => {
          consumed.add("T-RESET");
          return { result: "done" };
        };
        const deps = {
          ...makeDeps({ calls, devTaskCandidates, consumed, runner }),
          clock,
        };
        const loop = createLoopOrchestrator(deps);

        // Two empty ticks (fewer than the threshold of 3).
        await loop([job("shipwright-review", true)]);
        await loop([job("shipwright-review", true)]);

        // A tick with real work — dispatches T-RESET, resets the counter.
        await loop([job("shipwright-dev-task", true)]);

        // A further empty tick must still perform normal candidate collection
        // (i.e. backoff must NOT have triggered) — the counter was reset, not
        // just short of the threshold by coincidence.
        calls.length = 0;
        await loop([job("shipwright-review", true)]);
        expect(calls.length).toBeGreaterThan(0);
      },
    );
  });

  test("advancing the clock past backoffDurationMs resumes normal candidate collection", async () => {
    await withEnvOverrides(
      {
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS: "2",
        SHIPWRIGHT_LOOP_EMPTY_BACKOFF_MS: "60000", // 1 minute
      },
      async () => {
        const { clock, advanceMs } = makeMutableClockForBackoff(
          "2026-01-01T00:00:00Z",
        );
        const calls: string[] = [];
        const deps = { ...makeDeps({ calls }), clock };
        const loop = createLoopOrchestrator(deps);

        // 2 consecutive empty ticks trigger backoff (threshold = 2).
        await loop(ALL_PHASES_ON);
        await loop(ALL_PHASES_ON);

        // A tick within the window performs zero candidate-collection calls.
        calls.length = 0;
        await loop(ALL_PHASES_ON);
        expect(calls).toHaveLength(0);

        // Advance the clock past the backoff duration.
        advanceMs(60_001);

        // A tick after the window has elapsed resumes normal collection.
        calls.length = 0;
        await loop(ALL_PHASES_ON);
        expect(calls.length).toBeGreaterThan(0);
      },
    );
  });

  test("a tick where candidates exist but every claim loses to a sibling replica (409) does not count as an empty tick", async () => {
    // Models a busy, contended queue: real candidates are collected every
    // tick, but claimTask always 409s (returns false) — nothing ever
    // dispatches. Without tracking candidate presence separately from
    // dispatch success, 3 such ticks at threshold=3 would misfire the
    // empty-queue backoff even though the queue was never actually empty.
    await withEnvOverrides(
      { SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS: "3" },
      async () => {
        const { clock } = makeMutableClockForBackoff("2026-01-01T00:00:00Z");
        const calls: string[] = [];

        // getDevTaskCandidates() alternates: odd calls (the drain loop's
        // first iteration each tick) return one contended candidate; even
        // calls (the drain loop's second iteration, after the 409) return
        // an empty list — modeling "claimed by a sibling replica and gone
        // from the next ready-query", same finite-loop convention as the
        // existing 409 test above. Each tick makes exactly 2 calls, so the
        // parity stays aligned across tick boundaries.
        let devTaskCalls = 0;
        const getDevTaskCandidates = async () => {
          calls.push("devTask");
          devTaskCalls += 1;
          return devTaskCalls % 2 === 1
            ? [task("SWC-CONTENDED", "2026-01-01T00:00:00Z")]
            : [];
        };

        const deps = {
          ...makeDeps({
            calls,
            getDevTaskCandidates,
            claimTask: async () => false,
          }),
          clock,
        };
        const loop = createLoopOrchestrator(deps);

        // 3 consecutive contended ticks — each sees a real candidate (409s
        // on claim, nothing dispatched).
        await loop([job("shipwright-dev-task", true)]);
        await loop([job("shipwright-dev-task", true)]);
        await loop([job("shipwright-dev-task", true)]);

        // A 4th tick must still perform normal candidate collection —
        // backoff must NOT have armed, since none of the 3 prior ticks
        // actually collected zero candidates.
        calls.length = 0;
        await loop([job("shipwright-dev-task", true)]);
        expect(calls.length).toBeGreaterThan(0);
      },
    );
  });

  test("a tick where candidates exist but every claim throws (e.g. task-store 5xx) does not count as an empty tick", async () => {
    // Same scenario as the 409 case above, but via the throw path (CBD-2.1)
    // instead of a false return — the drain loop's per-tick
    // failedPreClaimTaskIds filter is what keeps this finite instead of the
    // candidate-list alternation used for the 409 variant.
    await withEnvOverrides(
      { SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS: "3" },
      async () => {
        const { clock } = makeMutableClockForBackoff("2026-01-01T00:00:00Z");
        const calls: string[] = [];
        const devTaskCandidates = [task("SWC-BOOM", "2026-01-01T00:00:00Z")];

        const deps = {
          ...makeDeps({
            calls,
            devTaskCandidates,
            claimTask: async () => {
              throw new Error("task-store 500");
            },
          }),
          clock,
        };
        const loop = createLoopOrchestrator(deps);

        await loop([job("shipwright-dev-task", true)]);
        await loop([job("shipwright-dev-task", true)]);
        await loop([job("shipwright-dev-task", true)]);

        calls.length = 0;
        await loop([job("shipwright-dev-task", true)]);
        expect(calls.length).toBeGreaterThan(0);
      },
    );
  });

  // ─── Unreconciled-agent warn tests (LPC-2.1 follow-up) ──────────────────────

  test("unreconciled-agent warn fires when shipwright-loop is present but no child phase rows exist", async () => {
    const deps = makeDeps();
    const loop = createLoopOrchestrator(deps);

    // shipwright-loop itself has no parentCronId, and there are no other rows
    // at all — the "never reconciled" case.
    const loopOnly: CronJobLike = {
      id: "shipwright-loop",
      name: "shipwright-loop",
      enabled: true,
      parentCronId: null,
    };

    const warnMessages = await withCapturedWarnings(async () => {
      await loop([loopOnly]);
    });

    const unreconciledWarnings = warnMessages.filter((msg) =>
      msg.includes("no child phase rows"),
    );
    expect(unreconciledWarnings).toHaveLength(1);
    expect(unreconciledWarnings[0]).toContain("shipwright-loop");
  });

  test("unreconciled-agent warn does not fire on a normal idle tick with reconciled child rows all disabled", async () => {
    const deps = makeDeps();
    const loop = createLoopOrchestrator(deps);

    const warnMessages = await withCapturedWarnings(async () => {
      await loop([
        job("shipwright-dev-task", false),
        job("shipwright-review", false),
        job("shipwright-patch", false),
      ]);
    });

    const unreconciledWarnings = warnMessages.filter((msg) =>
      msg.includes("no child phase rows"),
    );
    expect(unreconciledWarnings).toHaveLength(0);
  });

  test("unreconciled-agent warn does not fire when at least one phase is legitimately enabled", async () => {
    const consumed = new Set<string>();
    const deps = makeDeps({
      devTaskCandidates: [],
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    const warnMessages = await withCapturedWarnings(async () => {
      await loop(ALL_PHASES_ON);
    });

    const unreconciledWarnings = warnMessages.filter((msg) =>
      msg.includes("no child phase rows"),
    );
    expect(unreconciledWarnings).toHaveLength(0);
  });

  test("unreconciled-agent warn does not fire when no shipwright-loop row is present at all (unmigrated agent)", async () => {
    const deps = makeDeps();
    const loop = createLoopOrchestrator(deps);

    const warnMessages = await withCapturedWarnings(async () => {
      await loop([]);
    });

    const unreconciledWarnings = warnMessages.filter((msg) =>
      msg.includes("no child phase rows"),
    );
    expect(unreconciledWarnings).toHaveLength(0);
  });

  test("unreconciled-agent warn fires on partial reconciliation — one of three phase names has a same-parent child row, the rest don't", async () => {
    const deps = makeDeps();
    const loop = createLoopOrchestrator(deps);

    // shipwright-loop present; only shipwright-dev-task has been backfilled
    // with parentCronId === loopCronId so far. review/patch are still
    // top-level (unreconciled) rows, so they're ignored by
    // resolveLoopPhaseToggles and every toggle resolves false — but
    // `jobs.some((job) => job.parentCronId === loopCronId)` is true because
    // of the dev-task row alone. This is exactly the partial-reconciliation
    // gap the warn must catch.
    const loopJob: CronJobLike = {
      id: "shipwright-loop",
      name: "shipwright-loop",
      enabled: true,
      parentCronId: null,
    };
    const partiallyReconciled: CronJobLike[] = [
      loopJob,
      job("shipwright-dev-task", false),
      {
        id: "shipwright-review",
        name: "shipwright-review",
        enabled: true,
        parentCronId: null,
      },
      {
        id: "shipwright-patch",
        name: "shipwright-patch",
        enabled: true,
        parentCronId: null,
      },
    ];

    const warnMessages = await withCapturedWarnings(async () => {
      await loop(partiallyReconciled);
    });

    const unreconciledWarnings = warnMessages.filter((msg) =>
      msg.includes("no child phase rows"),
    );
    expect(unreconciledWarnings).toHaveLength(1);
    expect(unreconciledWarnings[0]).toContain("shipwright-loop");
  });

  // ─── Pre-claim tests (CBD-1.2) ──────────────────────────────────────────────

  test("a successful pre-claim (claimTask resolves true) proceeds to dispatch as before", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    const { runner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
    );
    const claimedIds: string[] = [];
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      consumed,
      claimTask: async (taskId: string) => {
        claimedIds.push(taskId);
        return true;
      },
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(claimedIds).toEqual(["SWC-1.1"]);
    expectDispatchedCommands(messages, ["/shipwright:dev-task SWC-1.1"]);
  });

  test("a 409 pre-claim conflict skips dispatch entirely — no runner call, no cron-run row", async () => {
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const { runner, messages } = makeRunner();
    const devTaskCandidates = [task("SWC-1.1", "2026-01-01T00:00:00Z")];
    // The candidate never gets consumed since we never dispatch — so without
    // some other termination condition the loop would spin forever. To keep
    // the test finite, the qualification stub returns the candidate exactly
    // once, then an empty list — modeling "the task got claimed by another
    // agent in production and no longer appears in the next collection pass".
    let calls = 0;
    const deps = makeDeps({
      getDevTaskCandidates: async () => {
        calls += 1;
        return calls === 1 ? devTaskCandidates : [];
      },
      runner,
      reporter,
      claimTask: async () => false,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(messages).toEqual([]);
    expect(creates).toEqual([]);
    expect(completes).toEqual([]);
    expect(skips).toEqual([]);
  });

  test("the drain loop continues past a skipped (409) item to the next candidate in the same tick", async () => {
    // Two dev-task candidates: SWC-CONFLICT (older, wins selection first) and
    // SWC-OK (younger). SWC-CONFLICT's claim always 409s, so it must never be
    // dispatched, but the drain must continue on to dispatch SWC-OK in the
    // SAME tick (no new cron tick needed). `consumed` models "no longer
    // qualifies" — the 409 claim itself adds the conflicting id to it, since
    // in production a task claimed by another agent stops appearing in the
    // next getDevTaskCandidates() ready-query.
    const consumed = new Set<string>();
    const { reporter, creates } = makeRecordingReporter();
    const devTaskCandidates = [
      task("SWC-CONFLICT", "2026-01-01T00:00:00Z"),
      task("SWC-OK", "2026-01-02T00:00:00Z"),
    ];
    const { runner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
    );
    let devTaskCalls = 0;
    const deps = makeDeps({
      getDevTaskCandidates: async () => {
        devTaskCalls += 1;
        return devTaskCandidates.filter((c) => !consumed.has(c.id));
      },
      runner,
      consumed,
      reporter,
      claimTask: async (taskId: string) => {
        if (taskId === "SWC-CONFLICT") {
          consumed.add(taskId);
          return false;
        }
        return true;
      },
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(devTaskCalls).toBeGreaterThan(1);
    expectDispatchedCommands(messages, ["/shipwright:dev-task SWC-OK"]);
    expect(creates.map((c) => c.itemId)).toEqual(["SWC-OK"]);
  });

  // ─── Pre-claim throw isolation (CBD-2.1) ───────────────────────────────────

  test("a thrown pre-claim (e.g. task-store 5xx) is caught per-item, skips only the offending task, and the drain still dispatches a younger candidate of a different type/phase in the same tick", async () => {
    // SWC-BOOM (older dev-task) always throws on claimTask — unlike a 409,
    // the throw means the claim never actually succeeded, so the task-store
    // record stays pending and would keep reappearing from
    // getDevTaskCandidates() forever without the fix's per-tick filter.
    // acme/x#7 (younger PR review candidate — a different item type AND
    // phase) must still dispatch in the same tick.
    const consumed = new Set<string>();
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-BOOM", "2026-01-01T00:00:00Z")];
    const reviewCandidates = [pr("acme/x#7", "2026-01-02T00:00:00Z", "review")];
    const { runner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates, review: reviewCandidates },
      consumed,
    );
    const deps = makeDeps({
      devTaskCandidates,
      reviewCandidates,
      runner,
      consumed,
      reporter,
      claimTask: async () => {
        throw new Error("task-store POST /tasks/SWC-BOOM/claim → 500");
      },
    });
    const loop = createLoopOrchestrator(deps);

    const warnings = await withCapturedWarnings(async () => {
      await loop(ALL_PHASES_ON);
    });

    // The whole tick did NOT abort — the PR candidate still dispatched
    // (with its pre-claim marker, per the default claimPr stub).
    expectDispatchedCommands(messages, [
      "/shipwright:review acme/x#7 [preclaim:acme/x#7:acme/x#7-sha]",
    ]);
    expect(creates.map((c) => c.itemId)).toEqual(["acme/x#7"]);
    expect(completes.map((c) => c.itemId)).toEqual(["acme/x#7"]);
    expect(skips).toEqual([]);

    // The failure is logged, observable, and identifies the offending item.
    expect(
      warnings.some((w) => w.includes("SWC-BOOM") && w.includes("500")),
    ).toBe(true);
  });

  test("repeated claimTask throws for the same item do not spin-loop it within one tick", async () => {
    // Only one candidate exists and its claim always throws. Without the
    // per-tick failedPreClaimTaskIds filter, the drain would re-select and
    // re-throw on it forever (getDevTaskCandidates keeps returning it since
    // it was never actually claimed) — this test bounds that: the loop must
    // terminate after exactly one claim attempt.
    const devTaskCandidates = [task("SWC-BOOM", "2026-01-01T00:00:00Z")];
    let claimAttempts = 0;
    let getCandidatesCalls = 0;
    const deps = makeDeps({
      getDevTaskCandidates: async () => {
        getCandidatesCalls += 1;
        return devTaskCandidates;
      },
      claimTask: async () => {
        claimAttempts += 1;
        throw new Error("task-store POST /tasks/SWC-BOOM/claim → 500");
      },
    });
    const loop = createLoopOrchestrator(deps);

    await withCapturedWarnings(async () => {
      await loop([job("shipwright-dev-task", true)]);
    });

    expect(claimAttempts).toBe(1);
    // Candidates are re-collected once more after the failed claim (to
    // confirm the drain is dry) but the same item is never re-claimed.
    expect(getCandidatesCalls).toBe(2);
  });

  test("a thrown PR pre-claim (e.g. task-store 5xx) is caught per-item, skips only the offending PR, and the drain still dispatches a younger candidate of a different type in the same tick", async () => {
    // acme/x#9 (older review candidate) always throws on claimPr — unlike a
    // 409, the throw means the claim never actually succeeded, so the
    // task-store record stays unclaimed and would keep reappearing from
    // getReviewCandidates() forever without the fix's per-tick filter.
    // SWC-YOUNG (younger dev-task — a different item type) must still
    // dispatch in the same tick.
    const consumed = new Set<string>();
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-YOUNG", "2026-01-02T00:00:00Z")];
    const reviewCandidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", "review")];
    const { runner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates, review: reviewCandidates },
      consumed,
    );
    const deps = makeDeps({
      devTaskCandidates,
      reviewCandidates,
      runner,
      consumed,
      reporter,
      claimPr: async () => {
        throw new Error("task-store POST /prs/claim → 500");
      },
    });
    const loop = createLoopOrchestrator(deps);

    const warnings = await withCapturedWarnings(async () => {
      await loop(ALL_PHASES_ON);
    });

    // The whole tick did NOT abort — the dev-task candidate still dispatched
    // (with claimTask's default stub, which resolves true).
    expectDispatchedCommands(messages, ["/shipwright:dev-task SWC-YOUNG"]);
    expect(creates.map((c) => c.itemId)).toEqual(["SWC-YOUNG"]);
    expect(completes.map((c) => c.itemId)).toEqual(["SWC-YOUNG"]);
    expect(skips).toEqual([]);

    // The failure is logged, observable, and identifies the offending item.
    expect(
      warnings.some((w) => w.includes("acme/x#9") && w.includes("500")),
    ).toBe(true);
  });

  test("repeated claimPr throws for the same item do not spin-loop it within one tick", async () => {
    // Only one PR candidate exists and its claim always throws. Without the
    // per-tick failedPreClaimPrIds filter, the drain would re-select and
    // re-throw on it forever (getReviewCandidates keeps returning it since
    // it was never actually claimed) — this test bounds that: the loop must
    // terminate after exactly one claim attempt.
    const reviewCandidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", "review")];
    let claimAttempts = 0;
    let getCandidatesCalls = 0;
    const deps = makeDeps({
      reviewCandidates: async () => {
        getCandidatesCalls += 1;
        return reviewCandidates;
      },
      claimPr: async () => {
        claimAttempts += 1;
        throw new Error("task-store POST /prs/claim → 500");
      },
    });
    const loop = createLoopOrchestrator(deps);

    await withCapturedWarnings(async () => {
      await loop([job("shipwright-review", true)]);
    });

    expect(claimAttempts).toBe(1);
    // Candidates are re-collected once more after the failed claim (to
    // confirm the drain is dry) but the same item is never re-claimed.
    expect(getCandidatesCalls).toBe(2);
  });

  // ─── Pre-claim clean-409 exclusion (RCG-1.2) ───────────────────────────────

  test("repeated claimTask clean 409s (resolves false, not throws) for the same item do not spin-loop it within one tick", async () => {
    // Twin of the CBD-2.1 "repeated claimTask throws" test above, but via the
    // expected-outcome 409 path (claimTask resolves false) instead of a
    // thrown error. Without adding the item to failedPreClaimTaskIds on this
    // path too, the drain would re-select and re-409 on it forever within
    // the tick (getDevTaskCandidates keeps returning it since it was never
    // actually claimed by us) — this test bounds that: the loop must
    // terminate after exactly one claim attempt.
    const devTaskCandidates = [task("SWC-CONTENDED", "2026-01-01T00:00:00Z")];
    let claimAttempts = 0;
    let getCandidatesCalls = 0;
    const deps = makeDeps({
      getDevTaskCandidates: async () => {
        getCandidatesCalls += 1;
        return devTaskCandidates;
      },
      claimTask: async () => {
        claimAttempts += 1;
        return false;
      },
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(claimAttempts).toBe(1);
    // Candidates are re-collected once more after the 409'd claim (to
    // confirm the drain is dry) but the same item is never re-claimed.
    expect(getCandidatesCalls).toBe(2);
  });

  test("repeated claimPr clean 409s (resolves null, not throws) for the same item do not spin-loop it within one tick", async () => {
    // Twin of the CBD-2.1 "repeated claimPr throws" test above, but via the
    // expected-outcome 409 path (claimPr resolves null) instead of a thrown
    // error. Without adding the item to failedPreClaimPrIds on this path
    // too, the drain would re-select and re-409 on it forever within the
    // tick (getReviewCandidates keeps returning it since it was never
    // actually claimed by us) — this test bounds that: the loop must
    // terminate after exactly one claim attempt.
    const reviewCandidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", "review")];
    let claimAttempts = 0;
    let getCandidatesCalls = 0;
    const deps = makeDeps({
      reviewCandidates: async () => {
        getCandidatesCalls += 1;
        return reviewCandidates;
      },
      claimPr: async () => {
        claimAttempts += 1;
        return null;
      },
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-review", true)]);

    expect(claimAttempts).toBe(1);
    // Candidates are re-collected once more after the 409'd claim (to
    // confirm the drain is dry) but the same item is never re-claimed.
    expect(getCandidatesCalls).toBe(2);
  });

  test("a thrown dispatch (e.g. runner timeout) is caught per-item, skips only the offending item, and the drain still dispatches a younger candidate of a different type/phase in the same tick (CBD-2.3)", async () => {
    // SWC-BOOM (older dev-task) claims successfully but its runner() call
    // always throws — unlike a pre-claim throw (CBD-2.1, isolated at the
    // claimTask/claimPr call sites), this proves the drain loop's dispatch()
    // call site itself isolates a thrown error per-item, not just the
    // pre-claim call sites. acme/x#7 (younger PR review candidate — a
    // different item type AND phase) must still dispatch in the same tick.
    const consumed = new Set<string>();
    const { reporter, creates, completes, skips } = makeRecordingReporter();
    const devTaskCandidates = [task("SWC-BOOM", "2026-01-01T00:00:00Z")];
    const reviewCandidates = [pr("acme/x#7", "2026-01-02T00:00:00Z", "review")];
    const { runner: drainingRunner, messages } = makeDrainingRunner(
      { devTask: devTaskCandidates, review: reviewCandidates },
      consumed,
    );
    // SWC-BOOM's claim succeeds (consumed on claim, matching real claim
    // semantics — see the drain-loop-continues-past-a-409 test above), but
    // dispatching it always throws from the runner. acme/x#7 dispatches
    // normally via the draining runner.
    const runner = async (
      message: string,
      onProgress?: ProgressCallback,
    ): Promise<ClaudeRunResult> => {
      if (message.includes("/shipwright:dev-task SWC-BOOM")) {
        throw new Error("claude run timed out for SWC-BOOM");
      }
      return drainingRunner(message, onProgress);
    };
    const deps = makeDeps({
      devTaskCandidates,
      reviewCandidates,
      runner,
      consumed,
      reporter,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    const warnings = await withCapturedWarnings(async () => {
      await loop(ALL_PHASES_ON);
    });

    // The whole tick did NOT abort — the PR candidate still dispatched
    // (with its pre-claim marker, per the default claimPr stub).
    expectDispatchedCommands(messages, [
      "/shipwright:review acme/x#7 [preclaim:acme/x#7:acme/x#7-sha]",
    ]);

    // The failed dev-task dispatch still reported a failed run (dispatch()'s
    // own reporting is unchanged by the fix) — it just didn't abort the tick.
    expect(creates.map((c) => c.itemId)).toEqual(["SWC-BOOM", "acme/x#7"]);
    expect(completes).toEqual([
      {
        cronId: "shipwright-loop",
        runId: "run-1",
        outcome: "failed",
        opts: { error: "claude run timed out for SWC-BOOM" },
        phaseId: "shipwright-dev-task",
        itemType: "task",
        itemId: "SWC-BOOM",
      },
      {
        cronId: "shipwright-loop",
        runId: "run-2",
        outcome: "completed",
        opts: {
          cacheCreationTokens: undefined,
          cacheReadTokens: undefined,
          inputTokens: undefined,
          outputTokens: undefined,
        },
        phaseId: "shipwright-review",
        itemType: "pr",
        itemId: "acme/x#7",
      },
    ]);
    expect(skips).toEqual([]);

    // The failure is logged, observable, and identifies the offending item.
    expect(warnings.some((w) => w.includes("SWC-BOOM"))).toBe(true);
  });

  // ─── Sentry per-item tag isolation (LO-1.1) ─────────────────────────────────

  test("LO-1.1: two dispatch() calls for different items produce Sentry events tagged with their own item, not each other's", async () => {
    // Both dispatched items fail at the runner — each dispatch() throw is
    // caught (CBD-2.3) but still calls cronRunReporter.completeRun BEFORE
    // rethrowing; the rethrow is what a real caller (index.ts's cron-sync
    // callback) would forward into reportCronFailure()'s
    // sentryClient?.captureException. Here we call captureException directly
    // inside a scripted runner failure path to prove item_type/item_id tag
    // isolation across two sequential dispatch()-triggering ticks — the
    // specific failure mode a bare Sentry.setTag() (shared mutable state)
    // would introduce is BOTH captured exceptions ending up tagged with the
    // LAST item dispatched, rather than each with its own.
    const { client: sentryClient, captured } = makeFakeSentryClient();

    // First tick: a single dev-task item whose dispatch always throws. The
    // throw is caught by dispatch()'s own catch block, which — per this
    // task's brief — must have already captured the exception to Sentry
    // under a scope tagged with THIS item's type/id before rethrowing.
    const consumedA = new Set<string>();
    const depsA = makeDeps({
      devTaskCandidates: [task("TASK-A", "2026-01-01T00:00:00Z")],
      consumed: consumedA,
      claimTask: consumingClaimTask(consumedA),
      sentryClient,
      runner: async () => {
        throw new Error("boom for TASK-A");
      },
    });
    const loopA = createLoopOrchestrator(depsA);
    await withCapturedWarnings(async () => {
      await loopA([job("shipwright-dev-task", true)]);
    });

    // Second tick: a different item (a PR, not a task — different itemType
    // too) whose dispatch also always throws, dispatched via a SEPARATE
    // orchestrator instance/tick from the first. A leaking/global tag
    // implementation would still show TASK-A's tags here (or worse, mix
    // both), since nothing about a naive Sentry.setTag() call scopes it to
    // a single dispatch.
    const consumedB = new Set<string>();
    const prCandidateB = pr("acme/y#42", "2026-01-01T00:00:00Z", "review");
    const depsB = makeDeps({
      reviewCandidates: [prCandidateB],
      consumed: consumedB,
      claimPr: async (candidate) => {
        consumedB.add(candidate.id);
        return { id: candidate.id, commitSha: candidate.commitSha };
      },
      sentryClient,
      runner: async () => {
        throw new Error("boom for acme/y#42");
      },
    });
    const loopB = createLoopOrchestrator(depsB);
    await withCapturedWarnings(async () => {
      await loopB([job("shipwright-review", true)]);
    });

    // Both dispatches' exceptions were captured...
    expect(captured).toHaveLength(2);

    // ...each tagged with its OWN item, not the other's. This is the
    // isolation assertion: a global-mutation implementation would make both
    // entries show the same (last-written) tags.
    expect(captured[0]?.tags.item_type).toBe("task");
    expect(captured[0]?.tags.item_id).toBe("TASK-A");
    expect((captured[0]?.err as Error | undefined)?.message).toBe(
      "boom for TASK-A",
    );

    expect(captured[1]?.tags.item_type).toBe("pr");
    expect(captured[1]?.tags.item_id).toBe("acme/y#42");
    expect((captured[1]?.err as Error | undefined)?.message).toBe(
      "boom for acme/y#42",
    );
  });

  test("LO-1.1: concurrent in-flight dispatch()es for different items do not cross-contaminate each other's Sentry tags", async () => {
    // Stronger isolation proof than the sequential test above: two
    // dispatch()-triggering ticks run CONCURRENTLY (both runners gated on
    // the same manually-released promise), so their withScope forks are
    // genuinely interleaved in the event loop, not just temporally
    // separated. A bare Sentry.setTag() global mutation would very likely
    // leak one item's tag onto the other's captured exception under this
    // interleaving.
    const { client: sentryClient, captured } = makeFakeSentryClient();

    let releaseA!: () => void;
    const gateA = new Promise<void>((res) => {
      releaseA = res;
    });
    let releaseB!: () => void;
    const gateB = new Promise<void>((res) => {
      releaseB = res;
    });

    const consumedA = new Set<string>();
    const depsA = makeDeps({
      devTaskCandidates: [task("CONC-A", "2026-01-01T00:00:00Z")],
      consumed: consumedA,
      claimTask: consumingClaimTask(consumedA),
      sentryClient,
      runner: async () => {
        await gateA;
        throw new Error("boom for CONC-A");
      },
    });

    const consumedB = new Set<string>();
    const prCandidateB = pr("acme/z#9", "2026-01-01T00:00:00Z", "patch");
    const depsB = makeDeps({
      patchCandidates: [prCandidateB],
      consumed: consumedB,
      claimPr: async (candidate) => {
        consumedB.add(candidate.id);
        return { id: candidate.id, commitSha: candidate.commitSha };
      },
      sentryClient,
      runner: async () => {
        await gateB;
        throw new Error("boom for acme/z#9");
      },
    });

    const loopA = createLoopOrchestrator(depsA);
    const loopB = createLoopOrchestrator(depsB);

    const tickA = withCapturedWarnings(async () => {
      await loopA([job("shipwright-dev-task", true)]);
    });
    const tickB = withCapturedWarnings(async () => {
      await loopB([job("shipwright-patch", true)]);
    });

    // Release B first, then A — deliberately the reverse of dispatch order,
    // so a stack/shared-state bug that just tracks "most recently entered
    // scope" can't accidentally pass by matching temporal order.
    releaseB();
    releaseA();
    await Promise.all([tickA, tickB]);

    expect(captured).toHaveLength(2);

    const taskCapture = captured.find(
      (c) => (c.err as Error | undefined)?.message === "boom for CONC-A",
    );
    const prCapture = captured.find(
      (c) => (c.err as Error | undefined)?.message === "boom for acme/z#9",
    );

    expect(taskCapture?.tags.item_type).toBe("task");
    expect(taskCapture?.tags.item_id).toBe("CONC-A");

    expect(prCapture?.tags.item_type).toBe("pr");
    expect(prCapture?.tags.item_id).toBe("acme/z#9");
  });

  // ─── Pre-claim tests (CBD-1.3 — PR items) ──────────────────────────────────

  for (const phase of ["review", "patch", "merge"] as const) {
    const optKey = `${phase}Candidates` as const;
    const command = `/shipwright:${phase}`;

    test(`a successful ${phase} pre-claim proceeds to dispatch with a marker appended`, async () => {
      const consumed = new Set<string>();
      const prCandidate = pr(
        "app-vitals/shipwright#1",
        "2026-01-01T00:00:00Z",
        phase,
      );
      const { runner, messages } = makeDrainingRunner(
        { [phase]: [prCandidate] },
        consumed,
      );
      const claimedPrs: WorkPrCandidate[] = [];
      const deps = makeDeps({
        [optKey]: [prCandidate],
        runner,
        consumed,
        claimPr: async (pr: WorkPrCandidate) => {
          claimedPrs.push(pr);
          return { id: "clx-record-id", commitSha: pr.commitSha };
        },
      });
      const loop = createLoopOrchestrator(deps);

      await loop([job(`shipwright-${phase}`, true)]);

      expect(claimedPrs).toHaveLength(1);
      expect(claimedPrs[0]?.id).toBe("app-vitals/shipwright#1");
      expectDispatchedCommands(messages, [
        `${command} app-vitals/shipwright#1 [preclaim:clx-record-id:app-vitals/shipwright#1-sha]`,
      ]);
    });

    test(`a 409 ${phase} pre-claim conflict skips dispatch entirely — no runner call, no cron-run row`, async () => {
      const { reporter, creates, completes, skips } = makeRecordingReporter();
      const { runner, messages } = makeRunner();
      const prCandidate = pr(
        "app-vitals/shipwright#1",
        "2026-01-01T00:00:00Z",
        phase,
      );
      // Return the candidate once, then empty — modeling "claimed by another
      // agent and no longer qualifying" so the drain terminates.
      let calls = 0;
      const deps = makeDeps({
        [optKey]: async () => {
          calls += 1;
          return calls === 1 ? [prCandidate] : [];
        },
        runner,
        reporter,
        claimPr: async () => null,
      });
      const loop = createLoopOrchestrator(deps);

      await loop([job(`shipwright-${phase}`, true)]);

      expect(messages).toEqual([]);
      expect(creates).toEqual([]);
      expect(completes).toEqual([]);
      expect(skips).toEqual([]);
    });

    test(`the drain loop continues past a skipped (409) ${phase} item to the next candidate`, async () => {
      const consumed = new Set<string>();
      const { reporter, creates } = makeRecordingReporter();
      const prCandidates = [
        pr("app-vitals/shipwright#1", "2026-01-01T00:00:00Z", phase),
        pr("app-vitals/shipwright#2", "2026-01-02T00:00:00Z", phase),
      ];
      const { runner, messages } = makeDrainingRunner(
        { [phase]: prCandidates },
        consumed,
      );
      const deps = makeDeps({
        [optKey]: async () => prCandidates.filter((c) => !consumed.has(c.id)),
        runner,
        consumed,
        reporter,
        claimPr: async (pr: WorkPrCandidate) => {
          if (pr.id === "app-vitals/shipwright#1") {
            consumed.add(pr.id);
            return null;
          }
          return { id: "clx-record-id", commitSha: pr.commitSha };
        },
      });
      const loop = createLoopOrchestrator(deps);

      await loop([job(`shipwright-${phase}`, true)]);

      expectDispatchedCommands(messages, [
        `${command} app-vitals/shipwright#2 [preclaim:clx-record-id:app-vitals/shipwright#2-sha]`,
      ]);
      expect(creates.map((c) => c.itemId)).toEqual(["app-vitals/shipwright#2"]);
    });
  }

  // ─── Redispatch-cooldown tests (CBD-2.2) ────────────────────────────────────
  //
  // hitl:true exclusion is NOT tested here — that gate lives at the candidate
  // collector level (check-patch.ts, check-review.ts skip a hitl'd PR before
  // it's ever returned as a WorkPrCandidate), not in the orchestrator. See
  // check-patch.unit.test.ts / check-review.unit.test.ts for that coverage.

  /** A Clock whose now() can be advanced between calls, for cooldown tests. */
  function makeMutableClock(initialIso: string): {
    clock: import("@app-vitals/agent-runtime/clock").Clock;
    advanceMs: (ms: number) => void;
  } {
    let current = new Date(initialIso);
    return {
      clock: { now: () => current },
      advanceMs: (ms: number) => {
        current = new Date(current.getTime() + ms);
      },
    };
  }

  test("a PR redispatched at the same commitSha within the cooldown window is suppressed on the next tick", async () => {
    const { clock } = makeMutableClock("2026-01-01T00:00:00Z");
    const { reporter, creates } = makeRecordingReporter();
    const patchCandidate = pr("acme/x#5", "2026-01-01T00:00:00Z", "patch");
    // Same unresolved candidate returned every tick — mirrors the real bug:
    // the PR still needs patch attention at the same commit every time it's
    // re-collected (e.g. CI still failing, findings still unaddressed).
    const deps = {
      ...makeDeps({ patchCandidates: [patchCandidate], reporter }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    // First tick: dispatches normally.
    await loop([job("shipwright-patch", true)]);
    expect(creates).toHaveLength(1);

    // Second tick, no time elapsed (well within the cooldown): suppressed.
    await loop([job("shipwright-patch", true)]);
    expect(creates).toHaveLength(1);
  });

  test("a PR redispatch is allowed again once the cooldown window elapses", async () => {
    const { clock, advanceMs } = makeMutableClock("2026-01-01T00:00:00Z");
    const { reporter, creates } = makeRecordingReporter();
    const patchCandidate = pr("acme/x#5", "2026-01-01T00:00:00Z", "patch");
    const deps = {
      ...makeDeps({ patchCandidates: [patchCandidate], reporter }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-patch", true)]);
    expect(creates).toHaveLength(1);

    // Past the 25-minute cooldown — a genuinely new cron tick's worth of time.
    advanceMs(26 * 60 * 1000);
    await loop([job("shipwright-patch", true)]);
    expect(creates).toHaveLength(2);
  });

  test("a PR redispatch is allowed immediately once its commitSha changes, even within the cooldown window", async () => {
    const { clock } = makeMutableClock("2026-01-01T00:00:00Z");
    const { reporter, creates } = makeRecordingReporter();
    let patchCandidate = pr("acme/x#5", "2026-01-01T00:00:00Z", "patch", {
      commitSha: "sha-v1",
    });
    const deps = {
      ...makeDeps({
        patchCandidates: () => Promise.resolve([patchCandidate]),
        reporter,
      }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-patch", true)]);
    expect(creates).toHaveLength(1);

    // A new commit landed (e.g. the author pushed a fix) — no time elapsed,
    // but the commitSha differs, so it must dispatch again right away.
    patchCandidate = { ...patchCandidate, commitSha: "sha-v2" };
    await loop([job("shipwright-patch", true)]);
    expect(creates).toHaveLength(2);
  });

  test("dispatching a review candidate for a PR does not suppress a patch candidate for the same PR id/commit within the cooldown window", async () => {
    // Regression coverage for the acme/x#5-shaped bug: the cooldown
    // key was bare pr.id, shared across phases. Review re-firing on an
    // unchanged commit would suppress patch's independent need to act on the
    // same PR (e.g. resolving a live merge conflict) for the full cooldown
    // window, even though the two phases have nothing to do with each other.
    const { clock } = makeMutableClock("2026-01-01T00:00:00Z");
    const { reporter, creates } = makeRecordingReporter();
    const reviewCandidate = pr("acme/x#5", "2026-01-01T00:00:00Z", "review");
    const patchCandidate = pr("acme/x#5", "2026-01-01T00:00:00Z", "patch", {
      commitSha: reviewCandidate.commitSha,
    });
    const deps = {
      ...makeDeps({
        reviewCandidates: [reviewCandidate],
        patchCandidates: [patchCandidate],
        reporter,
      }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    // Review dispatches first, recording a cooldown entry for this PR.
    await loop([job("shipwright-review", true)]);
    expect(creates).toHaveLength(1);

    // Patch has an independent need to act on the exact same PR id and
    // commitSha, well within review's cooldown window. It must not be
    // suppressed — a phase-scoped cooldown key keeps the two phases'
    // dispatch histories independent.
    await loop([job("shipwright-patch", true)]);
    expect(creates).toHaveLength(2);
  });

  test("the pre-claim marker is appended in the exact [preclaim:id:sha] format", async () => {
    const consumed = new Set<string>();
    const prCandidate = pr(
      "app-vitals/shipwright#1",
      "2026-01-01T00:00:00Z",
      "review",
    );
    const { runner, messages } = makeDrainingRunner(
      { review: [prCandidate] },
      consumed,
    );
    const deps = makeDeps({
      reviewCandidates: [prCandidate],
      runner,
      consumed,
      claimPr: async (_pr: WorkPrCandidate) => ({
        id: "clxRECORD",
        commitSha: "deadbeef1234",
      }),
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-review", true)]);

    expect(messages[0]).toEndWith(
      "/shipwright:review app-vitals/shipwright#1 [preclaim:clxRECORD:deadbeef1234]",
    );
  });

  // ─── Progress push + partial-usage-on-failure tests (CSU-3.1) ─────────────

  function usage(inputTokens = 100): ModelUsage {
    return {
      "claude-opus-4": {
        inputTokens,
        outputTokens: 50,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.1,
      },
    };
  }

  /** A mutable clock whose now() can be advanced between calls. */
  function makeMutableClockForProgress(initialIso: string): {
    clock: import("@app-vitals/agent-runtime/clock").Clock;
    advanceMs: (ms: number) => void;
  } {
    let current = new Date(initialIso);
    return {
      clock: { now: () => current },
      advanceMs: (ms: number) => {
        current = new Date(current.getTime() + ms);
      },
    };
  }

  test("onProgress is wired to recordProgress — a single progress emission during dispatch triggers exactly one recordProgress call", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-P1", "2026-01-01T00:00:00Z")];
    const { reporter, progressCalls } = makeRecordingReporter();
    const runner = async (
      _message: string,
      onProgress?: ProgressCallback,
    ): Promise<ClaudeRunResult> => {
      onProgress?.(usage());
      consumed.add("SWC-P1");
      return { result: "done" };
    };
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(progressCalls).toHaveLength(1);
    expect(progressCalls[0]?.modelBreakdown).toEqual([
      {
        model: "claude-opus-4",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUsd: 0.1,
      },
    ]);
    expect(progressCalls[0]?.runId).toBe("run-1");
  });

  test("debounce: two progress emissions less than 5s apart (per clock) result in only one recordProgress call", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-P2", "2026-01-01T00:00:00Z")];
    const { reporter, progressCalls } = makeRecordingReporter();
    const { clock, advanceMs } = makeMutableClockForProgress(
      "2026-01-01T00:00:00Z",
    );
    const runner = async (
      _message: string,
      onProgress?: ProgressCallback,
    ): Promise<ClaudeRunResult> => {
      onProgress?.(usage(100));
      advanceMs(2000); // < 5s later
      onProgress?.(usage(200));
      consumed.add("SWC-P2");
      return { result: "done" };
    };
    const deps = {
      ...makeDeps({ devTaskCandidates, runner, reporter, consumed }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(progressCalls).toHaveLength(1);
    expect(progressCalls[0]?.modelBreakdown?.[0]?.inputTokens).toBe(100);
  });

  test("debounce: a third progress emission past the 5s window triggers a second recordProgress call", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-P3", "2026-01-01T00:00:00Z")];
    const { reporter, progressCalls } = makeRecordingReporter();
    const { clock, advanceMs } = makeMutableClockForProgress(
      "2026-01-01T00:00:00Z",
    );
    const runner = async (
      _message: string,
      onProgress?: ProgressCallback,
    ): Promise<ClaudeRunResult> => {
      onProgress?.(usage(100)); // fires — first ever call
      advanceMs(2000); // +2s — still within 5s window
      onProgress?.(usage(200)); // skipped
      advanceMs(4000); // +6s total from first — past the 5s window
      onProgress?.(usage(300)); // fires
      consumed.add("SWC-P3");
      return { result: "done" };
    };
    const deps = {
      ...makeDeps({ devTaskCandidates, runner, reporter, consumed }),
      clock,
    };
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(progressCalls).toHaveLength(2);
    expect(progressCalls[0]?.modelBreakdown?.[0]?.inputTokens).toBe(100);
    expect(progressCalls[1]?.modelBreakdown?.[0]?.inputTokens).toBe(300);
  });

  test("an empty/undefined modelUsage from onProgress does not produce an empty recordProgress call", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-P4", "2026-01-01T00:00:00Z")];
    const { reporter, progressCalls } = makeRecordingReporter();
    const runner = async (
      _message: string,
      onProgress?: ProgressCallback,
    ): Promise<ClaudeRunResult> => {
      onProgress?.({});
      consumed.add("SWC-P4");
      return { result: "done" };
    };
    const deps = makeDeps({ devTaskCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(progressCalls).toHaveLength(0);
  });

  test("a runner throw carrying err.partialModelUsage (ClaudeTimeoutError) attaches modelBreakdown to the failed completeRun call", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-P5", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-P5");
      throw new ClaudeTimeoutError(600_000, "ceiling", usage(42));
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    // Resolves cleanly — the throw is caught per-item in the drain loop
    // (throw isolation), not propagated.
    await loop([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("failed");
  });

  test("a runner throw without partialModelUsage (plain Error) falls back to { error } only — unchanged from current behavior", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-P6", "2026-01-01T00:00:00Z")];
    const { reporter } = makeRecordingReporter();
    const opts: Array<{ error?: string; modelBreakdown?: unknown }> = [];
    const trackedReporter: CronRunReporter = {
      ...reporter,
      async completeRun(
        cronId,
        runId,
        completedAt,
        outcome,
        completeOpts,
        phaseId,
        itemType,
        itemId,
      ) {
        opts.push({
          error: completeOpts?.error,
          modelBreakdown: completeOpts?.modelBreakdown,
        });
        await reporter.completeRun(
          cronId,
          runId,
          completedAt,
          outcome,
          completeOpts,
          phaseId,
          itemType,
          itemId,
        );
      },
    };
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-P6");
      throw new Error("plain failure, no partial usage");
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter: trackedReporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    // Resolves cleanly — see the throw-isolation test above.
    await loop([job("shipwright-dev-task", true)]);

    expect(opts).toHaveLength(1);
    expect(opts[0]?.error).toBe("plain failure, no partial usage");
    expect(opts[0]?.modelBreakdown).toBeUndefined();
  });

  test("a runner throw with a ClaudeRunError (modelUsage, not partialModelUsage) falls back to { error } only", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-P7", "2026-01-01T00:00:00Z")];
    const { reporter } = makeRecordingReporter();
    const opts: Array<{ error?: string; modelBreakdown?: unknown }> = [];
    const trackedReporter: CronRunReporter = {
      ...reporter,
      async completeRun(
        cronId,
        runId,
        completedAt,
        outcome,
        completeOpts,
        phaseId,
        itemType,
        itemId,
      ) {
        opts.push({
          error: completeOpts?.error,
          modelBreakdown: completeOpts?.modelBreakdown,
        });
        await reporter.completeRun(
          cronId,
          runId,
          completedAt,
          outcome,
          completeOpts,
          phaseId,
          itemType,
          itemId,
        );
      },
    };
    const runner = async (): Promise<ClaudeRunResult> => {
      consumed.add("SWC-P7");
      throw new ClaudeRunError(
        "claude run failed",
        500,
        "boom",
        "session-1",
        usage(42),
      );
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter: trackedReporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    const loop = createLoopOrchestrator(deps);

    // Resolves cleanly — see the throw-isolation test above.
    await loop([job("shipwright-dev-task", true)]);

    expect(opts).toHaveLength(1);
    expect(opts[0]?.error).toBe("claude run failed");
    expect(opts[0]?.modelBreakdown).toBeUndefined();
  });

  test("a recordProgress rejection does not crash dispatch — the dispatch still completes normally", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-P8", "2026-01-01T00:00:00Z")];
    const failingReporter: CronRunReporter = {
      async createRun() {
        return "run-1";
      },
      async completeRun() {},
      async skipRun() {},
      async recordProgress() {
        throw new Error("admin API unreachable");
      },
      async recordSessionId() {},
    };
    const runner = async (
      _message: string,
      onProgress?: ProgressCallback,
    ): Promise<ClaudeRunResult> => {
      onProgress?.(usage());
      consumed.add("SWC-P8");
      return { result: "done" };
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter: failingReporter,
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    // Must resolve without throwing despite recordProgress rejecting.
    await expect(
      loop([job("shipwright-dev-task", true)]),
    ).resolves.toBeUndefined();
  });

  // ─── Skill/Agent dispatch push ─────────────────────────────────────────────

  /** The progress callback as the runtime calls it on a new dispatch. */
  type DispatchProgressCallback = (
    modelUsage: ModelUsage,
    phase?: undefined,
    telemetry?: RunTelemetry,
  ) => void;

  const dispatchTelemetry: RunTelemetry = {
    turns: 1,
    toolCalls: 1,
    skillUsage: [
      {
        kind: "skill",
        name: "example-skill",
        invocations: 1,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        invokeContextDelta: null,
      },
    ],
  };

  /** Runs one dev-task dispatch whose runner body drives the progress callback. */
  async function runProgressDispatch(
    emit: (
      onProgress: DispatchProgressCallback,
      advanceMs: (ms: number) => void,
    ) => void,
    reporter: CronRunReporter,
  ): Promise<void> {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-D1", "2026-01-01T00:00:00Z")];
    const { clock, advanceMs } = makeMutableClockForProgress(
      "2026-01-01T00:00:00Z",
    );
    const runner = async (
      _message: string,
      onProgress?: DispatchProgressCallback,
    ): Promise<ClaudeRunResult> => {
      if (onProgress) emit(onProgress, advanceMs);
      consumed.add("SWC-D1");
      return { result: "done" };
    };
    const deps = {
      ...makeDeps({ devTaskCandidates, runner, reporter, consumed }),
      clock,
    };

    await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);
  }

  test("a new dispatch reaches recordProgress with its skill usage before the run completes", async () => {
    const { reporter, progressCalls, completes } = makeRecordingReporter();
    let completesAtPush: number | undefined;
    const orderedReporter: CronRunReporter = {
      ...reporter,
      async recordProgress(...args) {
        completesAtPush = completes.length;
        await reporter.recordProgress(...args);
      },
    };

    await runProgressDispatch((onProgress) => {
      onProgress(usage(), undefined, dispatchTelemetry);
    }, orderedReporter);

    expect(progressCalls).toHaveLength(1);
    expect(progressCalls[0]?.skillUsage).toEqual(dispatchTelemetry.skillUsage);
    expect(progressCalls[0]?.modelBreakdown?.[0]?.inputTokens).toBe(100);
    expect(completesAtPush).toBe(0);
    expect(completes).toHaveLength(1);
  });

  test("debounce: a new dispatch inside the window is pushed at once", async () => {
    const { reporter, progressCalls } = makeRecordingReporter();

    await runProgressDispatch((onProgress, advanceMs) => {
      onProgress(usage(100));
      advanceMs(1000);
      onProgress(usage(200), undefined, dispatchTelemetry);
    }, reporter);

    expect(progressCalls).toHaveLength(2);
    expect(progressCalls[0]?.skillUsage).toBeUndefined();
    expect(progressCalls[1]?.skillUsage).toEqual(dispatchTelemetry.skillUsage);
    expect(progressCalls[1]?.lastHeartbeatAt).toEqual(
      new Date("2026-01-01T00:00:01Z"),
    );
  });

  test("debounce: a dispatch ahead of any usage is pushed and does not hold back the first token update", async () => {
    const { reporter, progressCalls } = makeRecordingReporter();

    await runProgressDispatch((onProgress, advanceMs) => {
      onProgress({}, undefined, dispatchTelemetry);
      advanceMs(1000);
      onProgress(usage(100));
    }, reporter);

    expect(progressCalls).toHaveLength(2);
    expect(progressCalls[0]?.modelBreakdown).toEqual([]);
    expect(progressCalls[0]?.skillUsage).toEqual(dispatchTelemetry.skillUsage);
    expect(progressCalls[1]?.modelBreakdown?.[0]?.inputTokens).toBe(100);
  });

  test("debounce: a token-only update soon after a dispatch that carried tokens stays debounced", async () => {
    const { reporter, progressCalls } = makeRecordingReporter();

    await runProgressDispatch((onProgress, advanceMs) => {
      onProgress(usage(100), undefined, dispatchTelemetry);
      advanceMs(1000);
      onProgress(usage(200));
    }, reporter);

    expect(progressCalls).toHaveLength(1);
  });

  test("a recordProgress rejection on a dispatch push leaves the dispatch result unchanged", async () => {
    const { reporter, completes } = makeRecordingReporter();
    let pushes = 0;
    const failingReporter: CronRunReporter = {
      ...reporter,
      async recordProgress() {
        pushes += 1;
        throw new Error("admin API unreachable");
      },
    };

    await runProgressDispatch((onProgress) => {
      onProgress({}, undefined, dispatchTelemetry);
    }, failingReporter);

    expect(pushes).toBe(1);
    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("completed");
  });

  // ─── Early session-id push (DTW-1.3) ───────────────────────────────────────

  test("a dev-task runner that fires onEarlySessionId pushes it via recordSessionId before the run completes", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-E1", "2026-01-01T00:00:00Z")];
    const { reporter, sessionIdCalls } = makeRecordingReporter();
    const callOrder: string[] = [];
    const trackedReporter: CronRunReporter = {
      ...reporter,
      async recordSessionId(cronId, runId, sessionId) {
        callOrder.push("recordSessionId");
        await reporter.recordSessionId(cronId, runId, sessionId);
      },
      async completeRun(
        cronId,
        runId,
        completedAt,
        outcome,
        opts,
        phaseId,
        itemType,
        itemId,
      ) {
        callOrder.push("completeRun");
        await reporter.completeRun(
          cronId,
          runId,
          completedAt,
          outcome,
          opts,
          phaseId,
          itemType,
          itemId,
        );
      },
    };

    const runner = async (
      _message: string,
      _onProgress?: ProgressCallback,
      _sessionKey?: string,
      onEarlySessionId?: EarlySessionIdCallback,
    ): Promise<ClaudeRunResult> => {
      // Fired synchronously, i.e. well before the run resolves.
      onEarlySessionId?.("sess-early-abc");
      consumed.add("SWC-E1");
      return { result: "done", sessionId: "sess-early-abc" };
    };

    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter: trackedReporter,
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-dev-task", true)]);

    expect(sessionIdCalls).toHaveLength(1);
    expect(sessionIdCalls[0]).toEqual({
      cronId: "shipwright-loop",
      runId: "run-1",
      sessionId: "sess-early-abc",
    });
    // Pushed as soon as the callback fired — not deferred to completion.
    expect(callOrder).toEqual(["recordSessionId", "completeRun"]);
  });

  test("a review dispatch pushes recordSessionId too — CRT-1.3 gave the PR phases their own sessionKey, so early-session capture is wired for them as well", async () => {
    // Pre-CRT-1.3 this asserted the opposite (no sessionKey → no
    // onEarlySessionId → no recordSessionId push). CRT-1.3 mints a
    // per-dispatch nonce sessionKey for review/patch/merge, and
    // onEarlySessionId is gated purely on `sessionKey` being truthy — so the
    // cron-run row now carries the session id for a PR-phase dispatch too,
    // which is exactly the observability the resume loop needs.
    const consumed = new Set<string>();
    const reviewCandidates = [pr("acme/x#3", "2026-01-01T00:00:00Z", "review")];
    const { reporter, sessionIdCalls } = makeRecordingReporter();

    const runner = async (
      _message: string,
      _onProgress?: ProgressCallback,
      _sessionKey?: string,
      onEarlySessionId?: EarlySessionIdCallback,
    ): Promise<ClaudeRunResult> => {
      onEarlySessionId?.("sess-review-1");
      consumed.add("acme/x#3");
      return { result: "done" };
    };

    const deps = makeDeps({ reviewCandidates, runner, reporter, consumed });
    const loop = createLoopOrchestrator(deps);

    await loop([job("shipwright-review", true)]);

    expect(sessionIdCalls).toHaveLength(1);
    expect(sessionIdCalls[0]?.sessionId).toBe("sess-review-1");
  });

  test("a plan dispatch still gets no sessionKey but now pushes recordSessionId — CES-1.2 decoupled the early-session-id push from sessionKey", async () => {
    // CRT-1.3 widened the sessionKey gate to review/patch/merge only; plan
    // deliberately keeps starting cold on every dispatch, so it must stay on
    // the undefined-sessionKey path. However, CES-1.2 decouples the
    // onEarlySessionId callback construction from sessionKey truthiness — the
    // callback is built unconditionally for every phase (including plan) so the
    // session id is captured in the cron-run row regardless.
    const consumed = new Set<string>();
    const planCandidates = [
      {
        id: "PLN-1.1",
        createdAt: "2026-01-01T00:00:00Z",
        phase: "plan" as const,
        repo: "acme/x",
        session: "sesh-1",
      },
    ];
    const { reporter, sessionIdCalls } = makeRecordingReporter();
    const sessionKeys: Array<string | undefined> = [];

    const runner = async (
      _message: string,
      _onProgress?: ProgressCallback,
      sessionKey?: string,
      onEarlySessionId?: EarlySessionIdCallback,
    ): Promise<ClaudeRunResult> => {
      sessionKeys.push(sessionKey);
      onEarlySessionId?.("sess-plan-1");
      consumed.add("PLN-1.1");
      return { result: "done" };
    };

    const deps = makeDeps({ planCandidates, runner, reporter, consumed });
    const original =
      process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED;
    process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED = "true";
    try {
      const loop = createLoopOrchestrator(deps);
      await loop([
        job("shipwright-plan", true),
        job("shipwright-dev-task", false),
      ]);
    } finally {
      if (original === undefined) {
        delete process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED;
      } else {
        process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED = original;
      }
    }

    expect(sessionKeys).toEqual([undefined]);
    expect(sessionIdCalls).toHaveLength(1);
    expect(sessionIdCalls[0]?.sessionId).toBe("sess-plan-1");
  });

  test("a plan-phase dispatch fires onEarlySessionId and pushes it via recordSessionId before the run completes", async () => {
    const consumed = new Set<string>();
    const planCandidates = [
      {
        id: "PLN-1.2",
        createdAt: "2026-01-01T00:00:00Z",
        phase: "plan" as const,
        repo: "acme/x",
        session: "sesh-2",
      },
    ];
    const { reporter, sessionIdCalls } = makeRecordingReporter();
    const callOrder: string[] = [];
    const trackedReporter: CronRunReporter = {
      ...reporter,
      async recordSessionId(cronId, runId, sessionId) {
        callOrder.push("recordSessionId");
        await reporter.recordSessionId(cronId, runId, sessionId);
      },
      async completeRun(
        cronId,
        runId,
        completedAt,
        outcome,
        opts,
        phaseId,
        itemType,
        itemId,
      ) {
        callOrder.push("completeRun");
        await reporter.completeRun(
          cronId,
          runId,
          completedAt,
          outcome,
          opts,
          phaseId,
          itemType,
          itemId,
        );
      },
    };

    const runner = async (
      _message: string,
      _onProgress?: ProgressCallback,
      _sessionKey?: string,
      onEarlySessionId?: EarlySessionIdCallback,
    ): Promise<ClaudeRunResult> => {
      // Fired synchronously, i.e. well before the run resolves.
      onEarlySessionId?.("sess-plan-early-xyz");
      consumed.add("PLN-1.2");
      return { result: "done", sessionId: "sess-plan-early-xyz" };
    };

    const deps = makeDeps({
      planCandidates,
      runner,
      reporter: trackedReporter,
      consumed,
    });
    const original =
      process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED;
    process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED = "true";
    try {
      const loop = createLoopOrchestrator(deps);
      await loop([job("shipwright-plan", true)]);
    } finally {
      if (original === undefined) {
        delete process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED;
      } else {
        process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED = original;
      }
    }

    expect(sessionIdCalls).toHaveLength(1);
    expect(sessionIdCalls[0]).toEqual({
      cronId: "shipwright-loop",
      runId: "run-1",
      sessionId: "sess-plan-early-xyz",
    });
    // Pushed as soon as the callback fired — not deferred to completion.
    expect(callOrder).toEqual(["recordSessionId", "completeRun"]);
  });

  test("a recordSessionId rejection does not crash dispatch", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("SWC-E2", "2026-01-01T00:00:00Z")];
    const failingReporter: CronRunReporter = {
      async createRun() {
        return "run-1";
      },
      async completeRun() {},
      async skipRun() {},
      async recordProgress() {},
      async recordSessionId() {
        throw new Error("admin API unreachable");
      },
    };
    const runner = async (
      _message: string,
      _onProgress?: ProgressCallback,
      _sessionKey?: string,
      onEarlySessionId?: EarlySessionIdCallback,
    ): Promise<ClaudeRunResult> => {
      onEarlySessionId?.("sess-early-boom");
      consumed.add("SWC-E2");
      return { result: "done" };
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter: failingReporter,
      consumed,
    });
    const loop = createLoopOrchestrator(deps);

    await expect(
      loop([job("shipwright-dev-task", true)]),
    ).resolves.toBeUndefined();
  });
});

// ─── Autonomous plan-session phase (PDR-4.1) ─────────────────────────────────

describe("createLoopOrchestrator — autonomous plan phase (PDR-4.1)", () => {
  const PLAN_ENV = "SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED";

  /**
   * Sets SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED (or deletes it when
   * `value` is undefined) for the duration of `fn`, restoring the prior value
   * afterward even if `fn` throws. Mirrors the backoff section's
   * withEnvOverrides helper.
   */
  async function withPlanEnv(
    value: string | undefined,
    fn: () => Promise<void>,
  ): Promise<void> {
    const original = process.env[PLAN_ENV];
    if (value === undefined) delete process.env[PLAN_ENV];
    else process.env[PLAN_ENV] = value;
    try {
      await fn();
    } finally {
      if (original === undefined) delete process.env[PLAN_ENV];
      else process.env[PLAN_ENV] = original;
    }
  }

  /** A plan-phase task candidate, as check-plan.ts's mapper produces it. */
  function planTask(
    id: string,
    createdAt: string,
    overrides: Partial<WorkTaskCandidate> = {},
  ): WorkTaskCandidate {
    return {
      id,
      createdAt,
      phase: "plan",
      repo: "acme/example-repo",
      session: "autonomous-dispatch",
      ...overrides,
    };
  }

  const PLAN_ON: CronJobLike[] = [
    job("shipwright-plan", true),
    job("shipwright-dev-task", true),
  ];

  // ─── AC #1: env var unset → byte-for-byte today's behavior ────────────────

  test("with the env var unset, plan candidates are never collected even when the shipwright-plan toggle is on", async () => {
    await withPlanEnv(undefined, async () => {
      const calls: string[] = [];
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        calls,
        consumed,
        runner,
        planCandidates: [planTask("PDR-1", "2020-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expect(calls).not.toContain("plan");
      expect(messages).toHaveLength(0);
    });
  });

  test('with the env var set to a non-"true" value, plan candidates are never collected', async () => {
    await withPlanEnv("false", async () => {
      const calls: string[] = [];
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        calls,
        consumed,
        runner,
        planCandidates: [planTask("PDR-1", "2020-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expect(calls).not.toContain("plan");
      expect(messages).toHaveLength(0);
    });
  });

  test("with the env var set but the shipwright-plan toggle off, plan candidates are never collected", async () => {
    await withPlanEnv("true", async () => {
      const calls: string[] = [];
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        calls,
        consumed,
        runner,
        planCandidates: [planTask("PDR-1", "2020-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop([
        job("shipwright-plan", false),
        job("shipwright-dev-task", true),
      ]);

      expect(calls).not.toContain("plan");
      expect(messages).toHaveLength(0);
    });
  });

  // ─── AC #2: enabled → claimed once and dispatched ─────────────────────────

  test("with the env var set and the toggle on, a flagged task is claimed and dispatched as /shipwright:plan-session {repo} {session} --autonomous {id}", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const claims: string[] = [];
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: async (taskId: string) => {
          claims.push(taskId);
          consumed.add(taskId);
          return true;
        },
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expect(claims).toEqual(["PDR-1"]);
      expectDispatchedCommands(messages, [
        "/shipwright:plan-session acme/example-repo autonomous-dispatch --autonomous PDR-1",
      ]);
    });
  });

  test("a plan dispatch is claimed exactly once even across two sequential ticks (the claim removes it from candidacy)", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const claims: string[] = [];
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: async (taskId: string) => {
          claims.push(taskId);
          consumed.add(taskId);
          return true;
        },
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);
      await loop(PLAN_ON);

      expect(claims).toEqual(["PDR-1"]);
      expect(messages).toHaveLength(1);
    });
  });

  test("a 409 on a plan task's pre-claim skips dispatch entirely and does not re-select it for the rest of the tick", async () => {
    await withPlanEnv("true", async () => {
      const claims: string[] = [];
      const { reporter, creates } = makeRecordingReporter();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        runner,
        reporter,
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: async (taskId: string) => {
          claims.push(taskId);
          return false; // 409 — a sibling replica claimed it first
        },
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expect(claims).toEqual(["PDR-1"]);
      expect(messages).toHaveLength(0);
      expect(creates).toHaveLength(0);
    });
  });

  test("a thrown pre-claim on a plan task is isolated to that item and does not abort the tick", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        devTaskCandidates: [task("SWC-1", "2026-02-01T00:00:00Z")],
        claimTask: async (taskId: string) => {
          if (taskId === "PDR-1") throw new Error("task-store 500");
          consumed.add(taskId);
          return true;
        },
      });
      const loop = createLoopOrchestrator(deps);

      const warnings = await withCapturedWarnings(async () => {
        await loop(PLAN_ON);
      });

      // The plan item is skipped for the tick; the dev-task item still ships.
      expectDispatchedCommands(messages, ["/shipwright:dev-task SWC-1"]);
      expect(
        warnings.some((w) => w.includes("Pre-claim failed for task PDR-1")),
      ).toBe(true);
    });
  });

  // ─── Merged FIFO pool ─────────────────────────────────────────────────────

  test("plan candidates share the merged strict-FIFO pool with dev-task — the older item wins regardless of phase", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        // dev-task candidate is OLDER, so it must be dispatched first.
        devTaskCandidates: [task("SWC-1", "2026-01-01T00:00:00Z")],
        planCandidates: [planTask("PDR-1", "2026-02-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expectDispatchedCommands(messages, [
        "/shipwright:dev-task SWC-1",
        "/shipwright:plan-session acme/example-repo autonomous-dispatch --autonomous PDR-1",
      ]);
    });
  });

  test("an older plan candidate is dispatched before a newer dev-task candidate", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        devTaskCandidates: [task("SWC-1", "2026-02-01T00:00:00Z")],
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expectDispatchedCommands(messages, [
        "/shipwright:plan-session acme/example-repo autonomous-dispatch --autonomous PDR-1",
        "/shipwright:dev-task SWC-1",
      ]);
    });
  });

  // ─── Reporting ────────────────────────────────────────────────────────────

  test('a plan dispatch reports itemType "task", the plain task id, and the shipwright-plan child row\'s phaseId', async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { reporter, creates, completes } = makeRecordingReporter();
      const { runner } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        reporter,
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expect(creates).toHaveLength(1);
      expect(creates[0]).toEqual({
        commandVariant: "default",
        cronId: "shipwright-loop",
        phaseId: "shipwright-plan",
        itemType: "task",
        itemId: "PDR-1",
      });
      expect(completes[0]?.outcome).toBe("completed");
      expect(completes[0]?.itemId).toBe("PDR-1");
    });
  });

  test('the work-queue snapshot tags a plan candidate with phase "plan"', async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { reporter: workQueueReporter, snapshots } =
        makeRecordingWorkQueueReporter();
      const { runner } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        workQueueReporter,
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expect(snapshots[0]?.items).toEqual([
        {
          type: "task",
          id: "PDR-1",
          title: undefined,
          phase: "plan",
          age: "2026-01-01T00:00:00Z",
          priority: "medium",
          effectivePriority: "medium",
          repo: "acme/example-repo",
        },
      ]);
    });
  });

  // ─── Defensive: un-dispatchable plan candidate ────────────────────────────

  test("a plan candidate missing repo/session is skipped (never claimed, never dispatched) and warns", async () => {
    await withPlanEnv("true", async () => {
      const claims: string[] = [];
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        runner,
        planCandidates: [
          planTask("PDR-1", "2026-01-01T00:00:00Z", { session: undefined }),
        ],
        claimTask: async (taskId: string) => {
          claims.push(taskId);
          return true;
        },
      });
      const loop = createLoopOrchestrator(deps);

      const warnings = await withCapturedWarnings(async () => {
        await loop(PLAN_ON);
      });

      expect(claims).toEqual([]);
      expect(messages).toHaveLength(0);
      expect(warnings.some((w) => w.includes("PDR-1"))).toBe(true);
    });
  });

  // ─── Merged-pool dedupe (plan-tagged copy wins) ───────────────────────────
  // The dedupe is a defensive backstop, not a load-bearing disjointness fix:
  // ready.ts excludes `kind === "prd"` outright (PDR-2.2, re-expressed on the
  // enum by TKD-1.1; the legacy `autonomousPlanSession` boolean it used to
  // also check was removed by TKD-1.3), so in practice check-dev-task's
  // `?ready=true` pool and check-plan's `?kind=prd&status=pending` pool don't
  // overlap — the two filters are exact complements. This test
  // exercises the backstop directly, by handing the orchestrator a task that
  // IS in both pools (as it would be if a foreign provider, a task-store
  // version skew, or a hand-written `kind` mismatch leaked one through): both
  // copies carry an identical createdAt, and
  // selectNextWorkItem's strict `<` keeps the first occurrence on a tie, so
  // without the dedupe the untagged dev-task copy would win and the PRD task
  // would be dispatched as /shipwright:dev-task, never reaching plan-session.

  test("a task present in BOTH the dev-task and plan pools dispatches as plan-session, not dev-task", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        devTaskCandidates: [task("PDR-1", "2026-01-01T00:00:00Z")],
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expectDispatchedCommands(messages, [
        "/shipwright:plan-session acme/example-repo autonomous-dispatch --autonomous PDR-1",
      ]);
    });
  });

  test("a duplicated task is claimed exactly once — the dev-task copy never produces a second dispatch", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const claims: string[] = [];
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        devTaskCandidates: [task("PDR-1", "2026-01-01T00:00:00Z")],
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: async (taskId: string) => {
          claims.push(taskId);
          consumed.add(taskId);
          return true;
        },
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expect(claims).toEqual(["PDR-1"]);
      expect(messages).toHaveLength(1);
    });
  });

  test("the work-queue snapshot lists a duplicated task once, tagged plan", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { reporter, snapshots } = makeRecordingWorkQueueReporter();
      const deps = makeDeps({
        consumed,
        runner: makeRunner().runner,
        workQueueReporter: reporter,
        devTaskCandidates: [task("PDR-1", "2026-01-01T00:00:00Z")],
        planCandidates: [planTask("PDR-1", "2026-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expect(snapshots[0]?.items).toEqual([
        {
          type: "task",
          id: "PDR-1",
          title: undefined,
          phase: "plan",
          age: "2026-01-01T00:00:00Z",
          priority: "medium",
          effectivePriority: "medium",
          repo: "acme/example-repo",
        },
      ]);
    });
  });

  test("a non-duplicated dev-task candidate is untouched by the dedupe", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const deps = makeDeps({
        consumed,
        runner,
        devTaskCandidates: [task("SWC-1", "2026-01-01T00:00:00Z")],
        planCandidates: [planTask("PDR-1", "2026-02-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const loop = createLoopOrchestrator(deps);

      await loop(PLAN_ON);

      expectDispatchedCommands(messages, [
        "/shipwright:dev-task SWC-1",
        "/shipwright:plan-session acme/example-repo autonomous-dispatch --autonomous PDR-1",
      ]);
    });
  });

  // ─── Backward compat: deps without a plan provider ────────────────────────

  test("an orchestrator built without a getPlanCandidates dep still runs cleanly with the phase enabled", async () => {
    await withPlanEnv("true", async () => {
      const consumed = new Set<string>();
      const { runner, messages } = makeRunner();
      const base = makeDeps({
        consumed,
        runner,
        devTaskCandidates: [task("SWC-1", "2026-01-01T00:00:00Z")],
        claimTask: consumingClaimTask(consumed),
      });
      const { getPlanCandidates: _omitted, ...withoutPlan } = base;
      const loop = createLoopOrchestrator(withoutPlan);

      await loop(PLAN_ON);

      expectDispatchedCommands(messages, ["/shipwright:dev-task SWC-1"]);
    });
  });
});

// ─── formatPreClaimMarker ────────────────────────────────────────────────────

describe("formatPreClaimMarker", () => {
  test("formats a bracket-delimited [preclaim:id:sha] marker", () => {
    expect(formatPreClaimMarker("clxRECORD", "deadbeef1234")).toBe(
      "[preclaim:clxRECORD:deadbeef1234]",
    );
  });
});

// ─── buildClaimPrRequest (POM-1.2) ─────────────────────────────────────────

describe("buildClaimPrRequest", () => {
  test("forwards authorLogin/headRefName/title from the candidate alongside repo/prNumber/commitSha/phase", () => {
    const candidate = pr("acme/x#9", "2026-01-01T00:00:00Z", "review", {
      authorLogin: "octocat",
      headRefName: "feat/some-branch",
      title: "Add the origin metrics dimension",
    });

    const request = buildClaimPrRequest(candidate, {
      repo: "acme/x",
      prNumber: 9,
    });

    expect(request).toEqual({
      repo: "acme/x",
      prNumber: 9,
      commitSha: candidate.commitSha,
      phase: "review",
      authorLogin: "octocat",
      headRefName: "feat/some-branch",
      title: "Add the origin metrics dimension",
    });
  });

  test("defaults phase to 'review' and leaves authorLogin/headRefName/title undefined when absent from the candidate", () => {
    const candidate = pr("acme/x#9", "2026-01-01T00:00:00Z", "review");
    const { phase: _drop, ...candidateWithoutPhase } = candidate;

    const request = buildClaimPrRequest(candidateWithoutPhase, {
      repo: "acme/x",
      prNumber: 9,
    });

    expect(request.phase).toBe("review");
    expect(request.authorLogin).toBeUndefined();
    expect(request.headRefName).toBeUndefined();
    expect(request.title).toBeUndefined();
  });

  test("passes through an explicit patch/merge phase unchanged", () => {
    const candidate = pr("acme/x#9", "2026-01-01T00:00:00Z", "merge", {
      authorLogin: "bodhi-agent",
    });

    const request = buildClaimPrRequest(candidate, {
      repo: "acme/x",
      prNumber: 9,
    });

    expect(request.phase).toBe("merge");
    expect(request.authorLogin).toBe("bodhi-agent");
  });

  // POF-1.2: mirrors the authorLogin/headRefName/title forwarding above for
  // the three new is_bot/label signals check-review.ts now sets on
  // WorkPrCandidate — this is the pure function that actually forwards them
  // into the claimPr() wrapper's outbound request.
  test("forwards authorIsBot/hasAutomatedLabel/hasShipwrightLabel from the candidate (POF-1.2)", () => {
    const candidate = pr("acme/x#9", "2026-01-01T00:00:00Z", "review", {
      authorIsBot: true,
      hasAutomatedLabel: false,
      hasShipwrightLabel: true,
    });

    const request = buildClaimPrRequest(candidate, {
      repo: "acme/x",
      prNumber: 9,
    });

    expect(request).toMatchObject({
      authorIsBot: true,
      hasAutomatedLabel: false,
      hasShipwrightLabel: true,
    });
  });

  test("leaves authorIsBot/hasAutomatedLabel/hasShipwrightLabel undefined when absent from the candidate (POF-1.2)", () => {
    const candidate = pr("acme/x#9", "2026-01-01T00:00:00Z", "review");

    const request = buildClaimPrRequest(candidate, {
      repo: "acme/x",
      prNumber: 9,
    });

    expect(request.authorIsBot).toBeUndefined();
    expect(request.hasAutomatedLabel).toBeUndefined();
    expect(request.hasShipwrightLabel).toBeUndefined();
  });
});

// ─── run telemetry forwarding ─────────────────────────────

describe("createLoopOrchestrator — run telemetry forwarding", () => {
  const telemetry: RunTelemetry = {
    firstTurn: {
      model: "claude-sonnet-4-6",
      messageId: "msg_1",
      inputTokens: 2,
      cacheCreationTokens: 100,
      cacheReadTokens: 50,
      contextTokens: 152,
    },
    turns: 4,
    toolCalls: 2,
    skillUsage: [
      {
        kind: "root",
        name: "root",
        invocations: 0,
        turns: 4,
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheCreationTokens: 4,
        invokeContextDelta: null,
      },
    ],
  };
  const stamp: RunContextStamp = {
    contextFingerprint: "abc123def456",
    pluginVersion: "1.2.3",
    claudeCodeVersion: "2.1.0",
  };
  const expectedFields = {
    contextBaseline: {
      model: "claude-sonnet-4-6",
      contextTokens: 152,
      inputTokens: 2,
      cacheCreationTokens: 100,
      cacheReadTokens: 50,
    },
    turns: 4,
    toolCalls: 2,
    contextFingerprint: "abc123def456",
    pluginVersion: "1.2.3",
    claudeCodeVersion: "2.1.0",
  };

  test("completion forwards telemetry and the context stamp to completeRun", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("PAU-A", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "done", telemetry }],
    );
    const deps = {
      ...makeDeps({ devTaskCandidates, runner, reporter, consumed }),
      contextStamp: () => stamp,
    };
    await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.opts).toMatchObject(expectedFields);
    expect(completes[0]?.opts?.skillUsage).toEqual(telemetry.skillUsage);
  });

  test("[silent] skip forwards telemetry and the context stamp to skipRun", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("PAU-B", "2026-01-01T00:00:00Z")];
    const { reporter, skips } = makeRecordingReporter();
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "Nothing.\n[silent]", telemetry }],
    );
    const deps = {
      ...makeDeps({ devTaskCandidates, runner, reporter, consumed }),
      contextStamp: () => stamp,
    };
    await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);

    expect(skips).toHaveLength(1);
    expect(skips[0]?.opts).toMatchObject(expectedFields);
  });

  test("a ClaudeTimeoutError's partialTelemetry is forwarded on the failed completeRun", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("PAU-C", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const runner = async (): Promise<ClaudeRunResult> => {
      throw new ClaudeTimeoutError(
        600_000,
        "ceiling",
        undefined,
        undefined,
        telemetry,
      );
    };
    const deps = {
      ...makeDeps({
        devTaskCandidates,
        runner,
        reporter,
        consumed,
        claimTask: consumingClaimTask(consumed),
      }),
      contextStamp: () => stamp,
    };
    await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("failed");
    expect(completes[0]?.opts).toMatchObject(expectedFields);
  });

  test("a ClaudeRunError's partialTelemetry is forwarded on the failed completeRun", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("PAU-D", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const runner = async (): Promise<ClaudeRunResult> => {
      throw new ClaudeRunError(
        "boom",
        undefined,
        "boom",
        undefined,
        undefined,
        telemetry,
      );
    };
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.opts?.turns).toBe(4);
    expect(completes[0]?.opts?.toolCalls).toBe(2);
    expect(completes[0]?.opts?.contextFingerprint).toBeUndefined();
  });

  test("a streamIncomplete run's telemetry is forwarded on the failed completeRun", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("PAU-SI", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const runner = async (): Promise<ClaudeRunResult> => ({
      result: "",
      streamIncomplete: true,
      telemetry,
    });
    const deps = makeDeps({
      devTaskCandidates,
      runner,
      reporter,
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("failed");
    expect(completes[0]?.opts?.turns).toBe(4);
    expect(completes[0]?.opts?.toolCalls).toBe(2);
  });

  test("without a contextStamp dep nothing extra is reported and dispatch does not error", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("PAU-E", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "done" }],
    );
    await createLoopOrchestrator(
      makeDeps({ devTaskCandidates, runner, reporter, consumed }),
    )([job("shipwright-dev-task", true)]);

    expect(completes).toHaveLength(1);
    expect(completes[0]?.outcome).toBe("completed");
    for (const k of [
      "contextBaseline",
      "turns",
      "toolCalls",
      "skillUsage",
      "contextFingerprint",
      "pluginVersion",
      "claudeCodeVersion",
    ]) {
      expect(completes[0]?.opts).not.toHaveProperty(k);
    }
  });

  test("a throwing contextStamp reader is warn-logged and the run proceeds unstamped", async () => {
    const consumed = new Set<string>();
    const devTaskCandidates = [task("PAU-F", "2026-01-01T00:00:00Z")];
    const { reporter, completes } = makeRecordingReporter();
    const { runner } = makeDrainingRunner(
      { devTask: devTaskCandidates },
      consumed,
      [{ result: "done", telemetry }],
    );
    const deps = {
      ...makeDeps({ devTaskCandidates, runner, reporter, consumed }),
      contextStamp: (): RunContextStamp => {
        throw new Error("fs boom");
      },
    };
    const warnings = await withCapturedWarnings(async () => {
      await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);
    });

    expect(warnings.some((w) => w.includes("context stamp failed"))).toBe(true);
    expect(completes[0]?.outcome).toBe("completed");
    expect(completes[0]?.opts?.turns).toBe(4);
    expect(completes[0]?.opts?.contextFingerprint).toBeUndefined();
  });
  describe("PRL-1.3 release of a still-held patch pre-claim", () => {
    const snap = (headSha: string): PatchStateSnapshot => ({
      headSha,
      findingRefs: ["thread:T@1"],
      mergeDirty: false,
      ciFailing: false,
    });

    let escalations = 0;
    const run = async (opts: {
      result: string;
      claimedBy: string | null;
      escalate?: boolean;
      releasePr?: (id: string) => Promise<void>;
    }) => {
      const consumed = new Set<string>();
      const { reporter } = makeRecordingReporter();
      const released: string[] = [];
      const patchCandidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", "patch")];
      const { runner } = makeDrainingRunner(
        { patch: patchCandidates },
        consumed,
        [{ result: opts.result }],
      );
      const deps = makeDeps({
        patchCandidates,
        runner,
        reporter,
        consumed,
        agentId: "agent-me",
        patchOutcome: {
          snapshot: async () => snap("aaaaaaa1"),
          escalate: async () => {
            escalations++;
          },
        },
        getPrState: async () => ({ claimedBy: opts.claimedBy }),
        releasePr:
          opts.releasePr ??
          (async (id: string) => {
            released.push(id);
          }),
        claimPr: async (c: WorkPrCandidate) => ({
          id: "pr-record-cuid-xyz",
          commitSha: c.commitSha,
        }),
      });
      await createLoopOrchestrator(deps)([job("shipwright-patch", true)]);
      return released;
    };

    test("silent + still held by this agent releases the claim", async () => {
      const released = await run({
        result: "nothing\n[silent]",
        claimedBy: "agent-me",
      });
      expect(released).toEqual(["pr-record-cuid-xyz"]);
    });

    test("silent + held by a sibling does not release", async () => {
      const released = await run({
        result: "nothing\n[silent]",
        claimedBy: "agent-other",
      });
      expect(released).toEqual([]);
    });

    test("completed (non-silent) run does not release", async () => {
      const released = await run({
        result: "pushed fix",
        claimedBy: "agent-me",
      });
      expect(released).toEqual([]);
    });

    test("silent + escalated (unsettled, same head) and still held releases", async () => {
      // identical before/after snapshots with findings => PHS-3.1 escalation
      escalations = 0;
      const released = await run({
        result: "nothing\n[silent]",
        claimedBy: "agent-me",
      });
      expect(escalations).toBe(1);
      expect(released).toEqual(["pr-record-cuid-xyz"]);
    });

    test("releasePr rejection is swallowed and the dispatch still resolves", async () => {
      await expect(
        run({
          result: "nothing\n[silent]",
          claimedBy: "agent-me",
          releasePr: async () => {
            throw new Error("boom");
          },
        }),
      ).resolves.toEqual([]);
    });
  });
});

// ─── DTA-1.3 — per-run command variant switch ────────────────────────────────

describe("command variant switch (DTA-1.3)", () => {
  const ALT = "SHIPWRIGHT_LOOP_DEV_TASK_ALT_COMMAND";
  const SHARE = "SHIPWRIGHT_LOOP_DEV_TASK_ALT_SHARE";

  async function withVariantEnv(
    env: Record<string, string>,
    fn: () => Promise<void>,
  ): Promise<void> {
    const saved = { [ALT]: process.env[ALT], [SHARE]: process.env[SHARE] };
    delete process.env[ALT];
    delete process.env[SHARE];
    Object.assign(process.env, env);
    try {
      await fn();
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  /** Runs one dev-task dispatch per id and returns messages + recorded creates. */
  async function dispatchTasks(
    ids: string[],
    extra: Partial<LoopOrchestratorDeps>,
  ) {
    const consumed = new Set<string>();
    const { reporter, creates } = makeRecordingReporter();
    const devTaskCandidates = ids.map((id, i) =>
      task(id, `2026-01-0${i + 1}T00:00:00Z`),
    );
    // claimTask (below) consumes each task, so a plain recording runner is
    // enough — a draining runner would double-consume the pool.
    const { runner, messages } = makeRunner();
    const loop = createLoopOrchestrator({
      ...makeDeps({
        devTaskCandidates,
        runner,
        reporter,
        consumed,
        claimTask: consumingClaimTask(consumed),
      }),
      ...extra,
    });
    await loop([job("shipwright-dev-task", true)]);
    return { messages, creates };
  }

  test("with no config every run uses the default command and records the default variant", async () => {
    await withVariantEnv({}, async () => {
      const { messages, creates } = await dispatchTasks(["T-1", "T-2"], {
        random: () => 0,
        commandExists: () => true,
      });
      expect(messages.every((m) => m.includes("/shipwright:dev-task T-"))).toBe(
        true,
      );
      expect(creates.map((c) => c.commandVariant)).toEqual([
        "default",
        "default",
      ]);
    });
  });

  test("a zero share never selects the alternate even when configured", async () => {
    await withVariantEnv(
      { [ALT]: "/shipwright:hitl", [SHARE]: "0" },
      async () => {
        const { messages } = await dispatchTasks(["T-1"], {
          random: () => 0,
          commandExists: () => true,
        });
        expect(messages[0]).toContain("/shipwright:dev-task T-1");
      },
    );
  });

  test("a configured share splits runs by the random draw and records the variant per run", async () => {
    await withVariantEnv(
      { [ALT]: "/shipwright:hitl", [SHARE]: "50" },
      async () => {
        const draws = [0.1, 0.9]; // 10 < 50 → alternate; 90 >= 50 → default
        const { messages, creates } = await dispatchTasks(["T-1", "T-2"], {
          random: () => draws.shift() ?? 0.99,
          commandExists: () => true,
        });
        expect(messages[0]).toContain("/shipwright:hitl T-1");
        expect(messages[1]).toContain("/shipwright:dev-task T-2");
        expect(creates.map((c) => c.commandVariant)).toEqual([
          "alternate",
          "default",
        ]);
      },
    );
  });

  test("an alternate command that fails validation falls back to the default", async () => {
    await withVariantEnv(
      { [ALT]: "/shipwright:does-not-exist", [SHARE]: "100" },
      async () => {
        const { messages, creates } = await dispatchTasks(["T-1"], {
          random: () => 0,
          commandExists: () => false,
        });
        expect(messages[0]).toContain("/shipwright:dev-task T-1");
        expect(creates[0]?.commandVariant).toBe("default");
      },
    );
  });
});

describe("resolvePhaseCommand default existence check (DTA-1.3)", () => {
  const KEY = "SHIPWRIGHT_LOOP_PATCH_ALT_COMMAND";
  const SHARE = "SHIPWRIGHT_LOOP_PATCH_ALT_SHARE";

  function withEnv(command: string, fn: () => void): void {
    const saved = [process.env[KEY], process.env[SHARE]];
    process.env[KEY] = command;
    process.env[SHARE] = "100";
    try {
      fn();
    } finally {
      for (const [name, value] of [
        [KEY, saved[0]],
        [SHARE, saved[1]],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  test("accepts a real plugin command", () => {
    withEnv("/shipwright:merge", () => {
      expect(resolvePhaseCommand("patch", () => 0)).toEqual({
        command: "/shipwright:merge",
        variant: "alternate",
      });
    });
  });

  test("rejects a nonexistent or malformed command", () => {
    for (const bad of ["/shipwright:does-not-exist", "merge", "/other:merge"]) {
      withEnv(bad, () => {
        expect(resolvePhaseCommand("patch", () => 0)).toEqual({
          command: "/shipwright:patch",
          variant: "default",
        });
      });
    }
  });
});

// ─── merge phase mapping (MPD-1.3) ──────────────────────────────────────────

describe("merge phase", () => {
  test("a merge candidate id round-trips to /shipwright:merge and a merge claim", () => {
    expect(resolvePhaseCommand("merge", () => 0.99).command).toBe(
      "/shipwright:merge",
    );
    const request = buildClaimPrRequest(
      { id: "acme/repo#7", age: "", phase: "merge", commitSha: "abc" },
      { repo: "acme/repo", prNumber: 7 },
    );
    expect(request).toMatchObject({ phase: "merge", prNumber: 7 });
  });
});

describe("resolvePhaseCommand merge alternate", () => {
  const KEY = "SHIPWRIGHT_LOOP_MERGE_ALT_COMMAND";
  const SHARE = "SHIPWRIGHT_LOOP_MERGE_ALT_SHARE";

  function withEnv(command: string, share: string, fn: () => void): void {
    const saved = [process.env[KEY], process.env[SHARE]];
    process.env[KEY] = command;
    process.env[SHARE] = share;
    try {
      fn();
    } finally {
      for (const [name, value] of [
        [KEY, saved[0]],
        [SHARE, saved[1]],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  test("picks /shipwright:patch via the real plugin existence check", () => {
    withEnv("/shipwright:patch", "100", () => {
      expect(resolvePhaseCommand("merge", () => 0)).toEqual({
        command: "/shipwright:patch",
        variant: "alternate",
      });
    });
  });

  test("keeps /shipwright:merge when the draw is outside the share", () => {
    withEnv("/shipwright:patch", "50", () => {
      expect(resolvePhaseCommand("merge", () => 0.99)).toEqual({
        command: "/shipwright:merge",
        variant: "default",
      });
    });
  });
});

// ─── Worktree cleanup after dispatch ─────────────────────────────────────────

describe("worktree cleanup after dispatch", () => {
  // events: interleaved "run" / "cleanup" markers so timing is observable.
  const runPr = async (opts: {
    phase: "review" | "patch";
    claimedBySequence: (string | null)[];
    enabled?: boolean;
    cleanup?: () => Promise<void>;
  }) => {
    const events: string[] = [];
    const consumed = new Set<string>();
    const candidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", opts.phase)];
    const { runner: inner } = makeDrainingRunner(
      { [opts.phase]: candidates },
      consumed,
      [{ result: "a" }, { result: "b" }, { result: "c" }, { result: "d" }],
    );
    let stateReads = 0;
    const deps = makeDeps({
      ...(opts.phase === "review"
        ? { reviewCandidates: candidates }
        : { patchCandidates: candidates }),
      runner: async (message, onProgress) => {
        events.push("run");
        return inner(message, onProgress);
      },
      consumed,
      agentId: "agent-me",
      getPrState: async () => {
        const v =
          opts.claimedBySequence[
            Math.min(stateReads++, opts.claimedBySequence.length - 1)
          ];
        return { claimedBy: v };
      },
      claimPr: async (c: WorkPrCandidate) => ({
        id: "pr-rec-1",
        commitSha: c.commitSha,
      }),
      isCleanupEnabled: () => opts.enabled ?? true,
      cleanupWorktree: async (t) => {
        events.push(`cleanup:${t.itemType}:${t.recordId}`);
        await opts.cleanup?.();
      },
    });
    await createLoopOrchestrator(deps)([job(`shipwright-${opts.phase}`, true)]);
    return events;
  };

  for (const phase of ["review", "patch"] as const) {
    test(`${phase}: cleans up once, only after all resume attempts`, async () => {
      // claimed for two resume checks, then released.
      const events = await runPr({
        phase,
        claimedBySequence: ["agent-me", "agent-me", null],
      });
      expect(events.filter((e) => e.startsWith("cleanup"))).toEqual([
        "cleanup:pr:pr-rec-1",
      ]);
      expect(events.at(-1)).toBe("cleanup:pr:pr-rec-1");
      expect(events.filter((e) => e === "run").length).toBeGreaterThan(1);
    });
  }

  test("review: claim still held after the loop → no cleanup", async () => {
    // Held through the resume loop and the final check.
    const events = await runPr({
      phase: "review",
      claimedBySequence: ["agent-me"],
    });
    expect(events.some((e) => e.startsWith("cleanup"))).toBe(false);
  });

  test("review: cleanupMergedWorktrees disabled → no cleanup", async () => {
    const events = await runPr({
      phase: "review",
      claimedBySequence: [null],
      enabled: false,
    });
    expect(events.some((e) => e.startsWith("cleanup"))).toBe(false);
  });

  test("review: a throwing cleanup never fails the dispatch", async () => {
    const events = await runPr({
      phase: "review",
      claimedBySequence: [null],
      cleanup: async () => {
        throw new Error("boom");
      },
    });
    expect(events).toContain("cleanup:pr:pr-rec-1");
  });

  const runTask = async (opts: {
    states: { status: string; claimedBy: string | null }[];
    enabled?: boolean;
  }) => {
    const cleaned: string[] = [];
    const consumed = new Set<string>();
    let i = 0;
    const deps = makeDeps({
      devTaskCandidates: [task("WC-1", "2026-01-01T00:00:00Z")],
      claimTask: consumingClaimTask(consumed),
      consumed,
      getTaskState: async () =>
        opts.states[Math.min(i++, opts.states.length - 1)] ?? null,
      runner: async () => ({ result: "done" }),
      isCleanupEnabled: () => opts.enabled ?? true,
      cleanupWorktree: async (t) => {
        cleaned.push(`${t.itemType}:${t.itemId}`);
      },
    });
    await createLoopOrchestrator(deps)([job("shipwright-dev-task", true)]);
    return cleaned;
  };

  test("dev-task: still in_progress → worktree kept for a later resume", async () => {
    const cleaned = await runTask({
      states: [{ status: "in_progress", claimedBy: null }],
    });
    expect(cleaned).toEqual([]);
  });

  test("dev-task: task left in_progress → cleaned once", async () => {
    const cleaned = await runTask({
      states: [{ status: "pr_open", claimedBy: null }],
    });
    expect(cleaned).toEqual(["task:WC-1"]);
  });

  test("dev-task: left in_progress but claim held → no cleanup", async () => {
    const cleaned = await runTask({
      states: [{ status: "blocked", claimedBy: "someone" }],
    });
    expect(cleaned).toEqual([]);
  });

  test("dev-task: policy disabled → no cleanup", async () => {
    const cleaned = await runTask({
      states: [{ status: "pr_open", claimedBy: null }],
      enabled: false,
    });
    expect(cleaned).toEqual([]);
  });
});

describe("Claude weekly-quota backoff", () => {
  const QUOTA_MSG =
    "claude exited 1: api_error_status=429 You've hit your weekly limit · resets 8pm (UTC)";
  const quotaErr = (msg = QUOTA_MSG, status: number | undefined = 429) =>
    new ClaudeRunError(msg, status, "r", "sess-q");

  function setup(
    opts: {
      err?: Error;
      random?: () => number;
      startIso?: string;
      candidates?: WorkTaskCandidate[];
      releaseTask?: (id: string) => Promise<void>;
      withSentry?: boolean;
    } = {},
  ) {
    let current = new Date(opts.startIso ?? "2026-07-10T15:00:00Z");
    const clock = { now: () => current };
    const advanceTo = (iso: string) => {
      current = new Date(iso);
    };
    const advanceMs = (ms: number) => {
      current = new Date(current.getTime() + ms);
    };
    const consumed = new Set<string>();
    const calls: string[] = [];
    const dispatched: string[] = [];
    const released: string[] = [];
    const counts: Array<{ name: string; value: number; options: unknown }> = [];
    const captured: unknown[] = [];
    const rec = makeRecordingReporter();
    const skipTracker = makeRecordingSkipTracker();
    let failing = true;
    const runner = async (): Promise<ClaudeRunResult> => {
      dispatched.push("run");
      if (failing) throw opts.err ?? quotaErr();
      return { result: "ok", sessionId: "s", cost: 0 } as ClaudeRunResult;
    };
    const base = makeDeps({
      devTaskCandidates: opts.candidates ?? [
        task("Q-1", "2026-01-01T00:00:00Z"),
        task("Q-2", "2026-01-02T00:00:00Z"),
      ],
      runner,
      reporter: rec.reporter,
      consumed,
      calls,
      claimTask: async (id: string) => {
        consumed.add(id);
        return true;
      },
      recordSkip: skipTracker.recordSkip,
    });
    const deps: LoopOrchestratorDeps = {
      ...base,
      clock,
      random: opts.random ?? (() => 0),
      releaseTask:
        opts.releaseTask ??
        (async (id: string) => {
          released.push(id);
        }),
      sentryClient: {
        captureException: (e: unknown) => {
          captured.push(e);
        },
        metrics: {
          count: (name: string, value: number, options?: unknown) => {
            counts.push({ name, value, options });
          },
        },
      } as unknown as LoopOrchestratorDeps["sentryClient"],
      agentId: "agent-me",
    };
    return {
      loop: createLoopOrchestrator(deps),
      advanceTo,
      advanceMs,
      calls,
      dispatched,
      released,
      counts,
      captured,
      rec,
      skipTracker,
      succeed: () => {
        failing = false;
      },
      consumed,
    };
  }

  async function warnings(fn: () => Promise<void>): Promise<string[]> {
    const orig = console.warn;
    const out: string[] = [];
    console.warn = (...a: unknown[]) => {
      out.push(a.join(" "));
    };
    try {
      await fn();
    } finally {
      console.warn = orig;
    }
    return out;
  }

  test("quota failure backs off until parsed reset, then resumes", async () => {
    const s = setup();
    await warnings(() => s.loop(ALL_PHASES_ON));
    // Stops draining after the quota failure: second task not dispatched.
    expect(s.dispatched.length).toBe(1);
    const callsAfterFirst = s.calls.length;

    s.advanceTo("2026-07-10T19:59:00Z");
    await s.loop(ALL_PHASES_ON);
    expect(s.calls.length).toBe(callsAfterFirst);
    expect(s.dispatched.length).toBe(1);

    s.advanceTo("2026-07-10T20:00:00Z");
    s.succeed();
    await s.loop(ALL_PHASES_ON);
    expect(s.calls.length).toBeGreaterThan(callsAfterFirst);
    expect(s.dispatched.length).toBeGreaterThan(1);
  });

  test("skip log line is distinct from empty-queue backoff", async () => {
    const s = setup();
    await warnings(() => s.loop(ALL_PHASES_ON));
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => {
      logs.push(a.join(" "));
    };
    try {
      await s.loop(ALL_PHASES_ON);
    } finally {
      console.log = orig;
    }
    expect(logs.some((l) => l.includes("Claude quota backoff active"))).toBe(
      true,
    );
    expect(logs.some((l) => l.includes("empty-queue backoff"))).toBe(false);
  });

  test("jitter is added within 0-60s", async () => {
    const lo = setup({ random: () => 0 });
    await warnings(() => lo.loop(ALL_PHASES_ON));
    expect(lo.rec.skips[0]?.skipReason).toBe(
      "claude:quota-exhausted until 2026-07-10T20:00:00.000Z",
    );
    const hi = setup({ random: () => 0.999999 });
    await warnings(() => hi.loop(ALL_PHASES_ON));
    const until = Date.parse(
      hi.rec.skips[0]?.skipReason.split("until ")[1] ?? "",
    );
    expect(until).toBeGreaterThan(Date.parse("2026-07-10T20:00:00Z"));
    expect(until).toBeLessThan(Date.parse("2026-07-10T20:01:00Z"));
  });

  test("unparseable reset falls back to 60 minutes", async () => {
    const s = setup({
      err: quotaErr(
        "claude exited 1: api_error_status=429 You've hit your limit",
      ),
    });
    await warnings(() => s.loop(ALL_PHASES_ON));
    expect(s.rec.skips[0]?.skipReason).toBe(
      "claude:quota-exhausted until 2026-07-10T16:00:00.000Z",
    );
  });

  test("reset more than 24h away falls back to 60 minutes", async () => {
    const s = setup({
      err: quotaErr(
        "claude exited 1: api_error_status=429 You've hit your limit resets 8pm (America/Los_Angeles)",
      ),
    });
    await warnings(() => s.loop(ALL_PHASES_ON));
    expect(s.rec.skips[0]?.skipReason).toBe(
      "claude:quota-exhausted until 2026-07-10T16:00:00.000Z",
    );
  });

  test("releases the failed task claim best-effort and swallows release errors", async () => {
    const ok = setup();
    await warnings(() => ok.loop(ALL_PHASES_ON));
    expect(ok.released).toEqual(["Q-1"]);

    const bad = setup({
      releaseTask: async () => {
        throw new Error("503");
      },
    });
    await warnings(() => bad.loop(ALL_PHASES_ON));
    expect(bad.rec.skips.length).toBe(1);
  });

  test("releases a failed PR claim through releasePr", async () => {
    const consumed = new Set<string>();
    const releasedPrs: string[] = [];
    const rec = makeRecordingReporter();
    const candidates = [pr("acme/x#9", "2026-01-01T00:00:00Z", "patch")];
    const deps: LoopOrchestratorDeps = {
      ...makeDeps({
        patchCandidates: candidates,
        consumed,
        reporter: rec.reporter,
        runner: async () => {
          throw quotaErr();
        },
        claimPr: async (c: WorkPrCandidate) => {
          consumed.add(c.id);
          return { id: "pr-rec-1", commitSha: c.commitSha };
        },
        releasePr: async (id: string) => {
          releasedPrs.push(id);
        },
      }),
      sentryClient: undefined,
    };
    await warnings(() =>
      createLoopOrchestrator(deps)([job("shipwright-patch", true)]),
    );
    expect(releasedPrs).toEqual(["pr-rec-1"]);
  });

  test("reports once per episode: one warn, one metric, one skipped run, no Sentry exception", async () => {
    const s = setup();
    const warns = await warnings(() => s.loop(ALL_PHASES_ON));
    expect(
      warns.filter((w) => w.includes("claude quota exhausted")).length,
    ).toBe(1);
    expect(s.counts).toEqual([
      {
        name: "claude_quota_exhausted",
        value: 1,
        options: { attributes: { agent_id: "agent-me" } },
      },
    ]);
    expect(s.rec.skips.length).toBe(1);
    expect(s.rec.skips[0]?.cronId).toBe("shipwright-loop");
    expect(s.captured.length).toBe(0);
    // failed run is still recorded, and the skip streak still advances
    expect(s.rec.completes[0]?.outcome).toBe("failed");
    expect(s.skipTracker.recordCalls[0]?.reason).toBe(
      DISPATCH_ERROR_SKIP_REASON,
    );

    // Ticks inside the window do not re-report.
    await s.loop(ALL_PHASES_ON);
    expect(s.counts.length).toBe(1);
    expect(s.rec.skips.length).toBe(1);

    // After the window, a new quota failure is a new episode.
    s.advanceTo("2026-07-11T02:00:00Z");
    await warnings(() => s.loop(ALL_PHASES_ON));
    expect(s.counts.length).toBe(2);
    expect(s.rec.skips.length).toBe(2);
  });

  test("works without a sentry client", async () => {
    const s = setup();
    await warnings(() => s.loop(ALL_PHASES_ON));
    expect(s.rec.skips.length).toBe(1);
  });

  test("non-quota ClaudeRunErrors and other 429s are unchanged", async () => {
    for (const err of [
      quotaErr("claude exited 1: boom", 500),
      quotaErr("claude exited 1: api_error_status=429 overloaded", 429),
    ]) {
      const s = setup({ err });
      await warnings(() => s.loop(ALL_PHASES_ON));
      expect(s.counts.length).toBe(0);
      expect(s.rec.skips.length).toBe(0);
      expect(s.released.length).toBe(0);
      // no backoff: next tick still collects candidates and dispatches
      const before = s.dispatched.length;
      await warnings(() => s.loop(ALL_PHASES_ON));
      expect(s.dispatched.length).toBeGreaterThanOrEqual(before);
      expect(s.dispatched.length).toBe(2);
    }
  });
});

describe("system-cron blocked reporting", () => {
  const COMMAND_ON = [job("shipwright-command", true)];
  const commandTask: WorkTaskCandidate = {
    id: "CMD-1",
    createdAt: "2026-01-01T00:00:00Z",
    phase: "command",
  };

  function setup(overrides: Partial<MakeDepsOptions> = {}) {
    const consumed = new Set<string>();
    const events: string[] = [];
    const loop = createLoopOrchestrator(
      makeDeps({
        commandCandidates: [commandTask],
        consumed,
        claimTask: consumingClaimTask(consumed),
        recordSkip: async () => {
          events.push("recordSkip");
        },
        reportSystemCronBlocked: async (taskId) => {
          events.push(`report ${taskId}`);
        },
        ...overrides,
      }),
    );
    return { loop, events };
  }

  test("reports once after a command dispatch", async () => {
    const { loop, events } = setup();
    await loop(COMMAND_ON);
    expect(events).toEqual(["report CMD-1"]);
  });

  test("reports after recordSkip when the runner throws", async () => {
    const { loop, events } = setup({
      runner: async () => {
        throw new Error("boom");
      },
    });
    await withCapturedWarnings(() => loop(COMMAND_ON));
    expect(events).toEqual(["recordSkip", "report CMD-1"]);
  });

  test("does not report for other phases", async () => {
    const consumed = new Set<string>();
    const { loop, events } = setup({
      commandCandidates: [],
      devTaskCandidates: [task("DEV-1", "2026-01-01T00:00:00Z")],
      consumed,
      claimTask: consumingClaimTask(consumed),
    });
    await loop(ALL_PHASES_ON);
    expect(events.filter((e) => e.startsWith("report"))).toEqual([]);
  });

  test("a failing reporter never changes the dispatch outcome", async () => {
    const rec = makeRecordingReporter();
    const { loop } = setup({
      reporter: rec.reporter,
      reportSystemCronBlocked: async () => {
        throw new Error("report failed");
      },
    });
    await withCapturedWarnings(() => loop(COMMAND_ON));
    expect(rec.completes.map((c) => c.outcome)).toEqual(["completed"]);
  });
});

// ─── Task store outage ───────────────────────────────────────────────────────

describe("task store unreachable", () => {
  type StoreMode = "ok" | "refused" | "http500";

  /** A real task-store client over an injected fetch and sleep. */
  function makeStore() {
    const state: { mode: StoreMode; sleeps: number[] } = {
      mode: "refused",
      sleeps: [],
    };
    const saved = {
      url: process.env.SHIPWRIGHT_TASK_STORE_URL,
      token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
    };
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.com";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
    const client = createTaskStoreClient({
      fetchFn: async () => {
        if (state.mode === "refused") {
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
            code: "ECONNREFUSED",
          });
        }
        if (state.mode === "http500") {
          return new Response("connect ECONNREFUSED 127.0.0.1:5432", {
            status: 500,
          });
        }
        return new Response(JSON.stringify({ tasks: [] }), { status: 200 });
      },
      sleepFn: async (ms) => {
        state.sleeps.push(ms);
      },
    });
    for (const [key, value] of [
      ["SHIPWRIGHT_TASK_STORE_URL", saved.url],
      ["SHIPWRIGHT_TASK_STORE_TOKEN", saved.token],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const getDevTaskCandidates = async (): Promise<WorkTaskCandidate[]> => {
      await client.query(new URLSearchParams({ ready: "true" }));
      return [];
    };
    return { state, getDevTaskCandidates };
  }

  function setup(overrides: Partial<LoopOrchestratorDeps> = {}) {
    const store = makeStore();
    const rec = makeRecordingReporter();
    const skipTracker = makeRecordingSkipTracker();
    const counts: string[] = [];
    const captured: unknown[] = [];
    const loop = createLoopOrchestrator({
      ...makeDeps({
        reporter: rec.reporter,
        getDevTaskCandidates: store.getDevTaskCandidates,
        recordSkip: skipTracker.recordSkip,
        resetSkip: skipTracker.resetSkip,
      }),
      sentryClient: {
        captureException: (err: unknown) => {
          captured.push(err);
        },
        metrics: {
          count: (name: string) => {
            counts.push(name);
          },
        },
      },
      ...overrides,
    });
    let skippedSignals = 0;
    const tick = (jobs: CronJobLike[] = ALL_PHASES_ON) =>
      loop(jobs, () => {
        skippedSignals += 1;
      });
    return {
      store,
      rec,
      skipTracker,
      counts,
      captured,
      tick,
      skippedSignals: () => skippedSignals,
    };
  }

  test("one and two failed ticks record a skipped run, warn and count, with no error", async () => {
    const s = setup();
    const warns = await withCapturedWarnings(async () => {
      await s.tick();
      await s.tick();
    });
    expect(s.store.state.sleeps).toEqual([1000, 3000, 1000, 3000]);
    expect(s.rec.skips.map((r) => r.cronId)).toEqual([
      "shipwright-loop",
      "shipwright-loop",
    ]);
    expect(s.rec.skips[0]?.skipReason).toContain("task-store:unreachable");
    expect(
      warns.filter((w) => w.includes("task store unreachable")).length,
    ).toBe(2);
    expect(s.counts).toEqual([
      "task_store_unreachable_tick",
      "task_store_unreachable_tick",
    ]);
    expect(s.captured).toEqual([]);
    expect(s.rec.completes).toEqual([]);
    expect(s.skippedSignals()).toBe(2);
  });

  test("the third consecutive failed tick raises an error", async () => {
    const s = setup();
    await withCapturedWarnings(async () => {
      await s.tick();
      await s.tick();
      await expect(s.tick()).rejects.toThrow(
        /unreachable for 3 loop ticks in a row.*ECONNREFUSED/,
      );
      // The outage goes on: keep raising.
      await expect(s.tick()).rejects.toThrow("4 loop ticks in a row");
    });
    expect(s.rec.skips.length).toBe(2);
    expect(s.counts.length).toBe(4);
  });

  test("a successful read resets the count", async () => {
    const s = setup();
    await withCapturedWarnings(async () => {
      await s.tick();
      await s.tick();
      s.store.state.mode = "ok";
      await s.tick();
      s.store.state.mode = "refused";
      await s.tick();
      await s.tick();
    });
    expect(s.rec.skips.length).toBe(4);
  });

  /** refused, refused, ok, refused, refused with one task phase enabled. */
  async function runOutageTwice(
    phase: string,
    provider: "getCommandCandidates" | "getPlanCandidates",
  ) {
    const store = makeStore();
    const s = setup({ [provider]: store.getDevTaskCandidates });
    const jobs = [job(phase, true)];
    await withCapturedWarnings(async () => {
      for (const mode of [
        "refused",
        "refused",
        "ok",
        "refused",
        "refused",
      ] as const) {
        store.state.mode = mode;
        await s.tick(jobs);
      }
    });
    expect(s.rec.skips.map((r) => r.skipReason)).toEqual([
      "task-store:unreachable (1 in a row)",
      "task-store:unreachable (2 in a row)",
      "task-store:unreachable (1 in a row)",
      "task-store:unreachable (2 in a row)",
    ]);
  }

  test("with only the command phase on, an outage is skipped and a successful read resets the count", async () => {
    await runOutageTwice("shipwright-command", "getCommandCandidates");
  });

  test("with only the plan phase on, an outage is skipped and a successful read resets the count", async () => {
    const original =
      process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED;
    process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED = "true";
    try {
      await runOutageTwice("shipwright-plan", "getPlanCandidates");
    } finally {
      if (original === undefined) {
        delete process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED;
      } else {
        process.env.SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED = original;
      }
    }
  });

  test("a tick that reads nothing from the task store does not reset the count", async () => {
    const s = setup();
    await withCapturedWarnings(async () => {
      await s.tick();
      await s.tick();
      await s.tick([job("shipwright-review", true)]);
      await expect(s.tick()).rejects.toThrow("3 loop ticks in a row");
    });
  });

  test("never calls recordSkip", async () => {
    const s = setup();
    await withCapturedWarnings(async () => {
      await s.tick();
      await s.tick();
      await s.tick().catch(() => {});
    });
    expect(s.skipTracker.recordCalls).toEqual([]);
  });

  test("an HTTP error response is still an error, even when its body mentions ECONNREFUSED", async () => {
    const s = setup();
    s.store.state.mode = "http500";
    await expect(s.tick()).rejects.toThrow("500");
    expect(s.rec.skips).toEqual([]);
    expect(s.counts).toEqual([]);
  });

  test("a failure later in a drain, after a dispatch, is recorded without recordSkip", async () => {
    let calls = 0;
    const store = makeStore();
    const s = setup({
      getDevTaskCandidates: async () => {
        calls += 1;
        if (calls === 1) return [task("DEV-1", "2026-01-01T00:00:00Z")];
        return store.getDevTaskCandidates();
      },
    });
    await withCapturedWarnings(() => s.tick());
    expect(s.rec.completes.length).toBe(1);
    expect(s.rec.skips.at(-1)?.skipReason).toContain("task-store:unreachable");
    expect(s.skipTracker.recordCalls).toEqual([]);
    // GitHub may already have been used, so the tick is not reported as idle.
    expect(s.skippedSignals()).toBe(0);
  });
});
