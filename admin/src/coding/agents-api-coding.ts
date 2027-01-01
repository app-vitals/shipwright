/**
 * admin/src/coding/agents-api-coding.ts
 * The coding extension's admin API routes — OpenAPIHono app factory, mounted
 * by codingAdminExtension.apiRoutes after the platform APIs (AEP-3.2: split
 * out of agents-api.ts, which keeps the platform CRUD API).
 *
 * Routes:
 *   GET  /agents/{id}/phase-methodology          — list phase-methodology overrides
 *   PUT  /agents/{id}/phase-methodology/{phase}  — set/clear one phase's override
 *   GET  /agents/all/cron-runs/adherence — fleet dev-task adherence (admin)
 *   GET  /agents/{id}/adherence         — one agent's dev-task adherence
 *   GET  /agents/all/cron-runs/adherence-summary — summarised, account-scoped adherence
 *   GET  /agents/all/cron-runs/adherence-trend   — the same, bucketed by day or week
 *   GET  /agents/all/cron-runs/adherence-skipped — skipped-step rows (the CSV's), paged
 *   GET  /agents/all/cron-runs/adherence-runs    — every run on one task or PR, with steps
 *   GET  /agents/all/cron-runs/adherence-compare — one command over two periods
 *   GET  /agents/all/cron-runs/summary           — runs, cost, tokens, duration by command/agent/day
 *   POST /agents/{id}/work-queue                 — push a work-queue snapshot
 *   GET  /agents/{id}/work-queue                 — latest work-queue snapshot
 *
 * Auth and errors match the platform API exactly: the same combined auth
 * middleware (admin key | per-agent bearer | session cookie) and the same
 * OpenAPIHono defaults (createAdminApiHono). In the composed admin the
 * platform API's `/agents/*` middleware has already authenticated the request
 * by the time these routes run, so this app's own auth only runs when it
 * hasn't (e.g. mounted alone) — never twice.
 *
 * codingAdminOpenApi() contributes these routes and their schemas to the
 * generated admin/openapi.json at their historical positions, keeping the
 * document byte-identical to the pre-split one.
 */

import type { ToolsTokenPolicyRule } from "@app-vitals/agent-admin/auth";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  type CallerScopeResolver,
  createAdminAuthMiddleware,
  memberOnlyCallerScopeResolver,
  NotFoundError,
} from "@app-vitals/agent-admin/auth";
import type {
  AdminExtension,
  AdminOpenApiContribution,
} from "@app-vitals/agent-admin/boot";
import {
  AgentIdParamSchema,
  createAdminApiHono,
  cronRunStatsQuerySchema,
  ErrorSchema,
} from "@app-vitals/agent-admin/openapi";
import type {
  AgentMemberService,
  AgentService,
  AgentTokenService,
} from "@app-vitals/agent-admin/services";
import type { PoolLike } from "@app-vitals/agent-lib/pool-observability";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import {
  type AccountScope,
  accountScope,
  scopeAccountId,
  scopeFromAccountId,
} from "./account-scope.ts";
import {
  assertAdherenceAccess,
  type OwnAccountResolver,
  resolveAdherenceScope as resolveAdherenceScopeFor,
} from "./adherence-access-policy.ts";
import {
  type AgentPhaseMethodologyService,
  normalizeSubagentList,
} from "./agent-phase-methodology.ts";
import type { AgentWorkQueueService } from "./agent-work-queue.ts";
import { codingPrincipalFromContext } from "./coding-principal.ts";
import {
  ADHERENCE_COMMANDS,
  type AdherenceCommand,
  adherenceCompare,
  adherenceItemRuns,
  adherenceSkippedSteps,
  adherenceSummary,
  adherenceTrend,
  COMPARE_MIN_RUNS_DEFAULT,
  comparePeriods,
  type AdherenceService,
} from "./adherence.ts";
import {
  AgentPhaseMethodologySchema,
  AgentWorkQueueSnapshotSchema,
  PhaseParamSchema,
  PushWorkQueueSnapshotBodySchema,
  PutAgentPhaseMethodologyBodySchema,
} from "./openapi-schemas-coding.ts";
import type { RunsSummaryService } from "./runs-summary.ts";

/** The rule shape runtimeTokenPolicy() returns (RoutePolicyRule isn't exported). */
type RuntimeRoutePolicyRule = ReturnType<
  NonNullable<AdminExtension["runtimeTokenPolicy"]>
>[number];

// ─── Tools-token policy ─────────────────────────────────────────────────────────

/**
 * Tools-kind token policy for the coding routes. A tools token runs inside an
 * agent session, so it must not repoint the agent's phases to another subagent
 * type (PUT phase-methodology) or forge the admin queue view (POST work-queue,
 * which only the runtime coding extension posts). Read routes skills use stay
 * allowed, declared explicitly: since agent-admin 1.142.0 an undeclared
 * /agents/** route is denied for tools tokens. Enforced in two places: the
 * extension's toolsTokenPolicy hook (startAdmin's guard) and this app's own
 * auth middleware (createCodingAdminApiApp).
 */
export const CODING_TOOLS_TOKEN_POLICY: readonly ToolsTokenPolicyRule[] = [
  {
    method: "PUT",
    path: "/agents/{id}/phase-methodology/{phase}",
    decision: "deny",
    note: "a tools token could repoint its own phases to another subagent type",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/phase-methodology/{phase}",
    decision: "deny",
    note: "a tools token could drop its own phase override",
  },
  {
    method: "POST",
    path: "/agents/{id}/work-queue",
    decision: "deny",
    note: "only the runtime coding extension posts the work queue",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/adherence",
    decision: "deny",
    note: "fleet-wide report is admin-only; no skill or script calls it with a tools token",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/adherence-summary",
    decision: "deny",
    note: "summarised adherence is read by the metrics service key and admins; no skill or script calls it with a tools token",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/adherence-trend",
    decision: "deny",
    note: "bucketed adherence is read by admins and platform keys; no skill or script calls it with a tools token",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/adherence-skipped",
    decision: "deny",
    note: "skipped-step rows are read by admins and platform keys; no skill or script calls it with a tools token",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/adherence-runs",
    decision: "deny",
    note: "per-item adherence runs are read by admins and platform keys; no skill or script calls it with a tools token",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/adherence-compare",
    decision: "deny",
    note: "the adherence period comparison is read by admins and platform keys; no skill or script calls it with a tools token",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/summary",
    decision: "deny",
    note: "run summaries are read by the metrics service key and admins; no skill or script calls it with a tools token",
  },
  {
    method: "GET",
    path: "/agents/{id}/phase-methodology",
    decision: "allow",
  },
  {
    method: "GET",
    path: "/agents/{id}/work-queue",
    decision: "allow",
    note: "skills read it to investigate crons",
  },
  {
    method: "GET",
    path: "/agents/{id}/adherence",
    decision: "allow",
  },
];

// ─── Runtime-token policy ───────────────────────────────────────────────────────

/**
 * Runtime-kind token allow rules for the coding routes. The runtime calls two
 * of them: its work-queue reporter POSTs the ranked snapshot
 * (agent/src/coding/work-queue-reporter.ts), and the investigate-stuck skill
 * reads it back with GET (plugins/shipwright/skills/investigate-stuck/SKILL.md,
 * using $SHIPWRIGHT_AGENT_API_KEY). Phase-methodology overrides reach the
 * runtime through the platform's GET /agents/{id}/config, and nothing in
 * agent/ or plugins/ calls the adherence routes with a runtime token, so none
 * of those are declared: in `enforce` mode (SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE)
 * they are refused for runtime tokens.
 */
export const CODING_RUNTIME_TOKEN_POLICY: ReadonlyArray<RuntimeRoutePolicyRule> =
  [
    { method: "POST", path: "/agents/{id}/work-queue" },
    { method: "GET", path: "/agents/{id}/work-queue" },
  ];

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CodingAdminApiDeps {
  agentService: Pick<AgentService, "exists" | "getSummary">;
  agentPhaseMethodologyService: Pick<
    AgentPhaseMethodologyService,
    "listAll" | "upsert" | "remove"
  >;
  agentWorkQueueService: Pick<AgentWorkQueueService, "push" | "get">;
  /** DTA-1.2 — optional; the adherence routes 404 when absent. */
  adherenceService?: Pick<AdherenceService, "report">;
  /** Optional; GET /agents/all/cron-runs/summary 404s when absent. */
  runsSummaryService?: Pick<RunsSummaryService, "summary">;
  // Auth — the same deps the platform API's middleware is built from.
  agentTokenService: Pick<AgentTokenService, "validate">;
  agentMemberService: Pick<AgentMemberService, "listByEmail">;
  /** Account-aware caller-scope resolver (SSP-2.1); defaults to AgentMember-only. */
  callerScopeResolver?: CallerScopeResolver;
  sessionSecret: string;
  /** Parsed SHIPWRIGHT_ADMIN_API_KEYS — optional; absent means env key auth is disabled. */
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Optional Sentry client for unhandled errors (see AdminDeps.sentryClient). */
  sentryClient?: ErrorCapturingClient;
  /** Admin's pg pool (see AdminDeps.pool) for pool-timeout capture context. */
  pool?: PoolLike;
}

// ─── Response schema helpers ────────────────────────────────────────────────────

const PhaseMethodologyWrapperSchema = z
  .object({ phaseMethodology: AgentPhaseMethodologySchema })
  .openapi("PhaseMethodologyWrapper");

const PhaseMethodologyListWrapperSchema = z
  .object({ phaseMethodology: z.array(AgentPhaseMethodologySchema) })
  .openapi("PhaseMethodologyListWrapper");

const jsonError = {
  content: { "application/json": { schema: ErrorSchema } },
};

const WorkQueueSnapshotWrapperSchema = z
  .object({ snapshot: AgentWorkQueueSnapshotSchema })
  .openapi("WorkQueueSnapshotWrapper");

// ─── Route definitions ──────────────────────────────────────────────────────────

const listPhaseMethodologyRoute = createRoute({
  method: "get",
  path: "/agents/{id}/phase-methodology",
  summary: "List phase-methodology overrides",
  description:
    "Returns every phase-methodology override configured for the agent — which subagent type handles each pipeline phase (prd, plan-session, review, patch, deploy, dev-task). A phase with no explicit override is simply absent from this list; see GET /agents/:id/config's `phaseMethodology` map for the full six-phase view with defaults filled in.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of phase-methodology overrides",
      content: {
        "application/json": { schema: PhaseMethodologyListWrapperSchema },
      },
    },
    404: { description: "Agent not found", ...jsonError },
  },
});

const putPhaseMethodologyRoute = createRoute({
  method: "put",
  path: "/agents/{id}/phase-methodology/{phase}",
  summary: "Set a phase's subagent-type override",
  description:
    "Upserts the `subagentType` override for one pipeline phase. Passing `subagentType: null` clears the override (the phase falls back to its default methodology). For the `review` phase only, `subagentType` may be a comma-separated list of up to 5 subagent types; each entry is `subagent_type` or `subagent_type@model` (model: haiku, sonnet, opus or a Codex slug such as gpt-5.5; a leading `$` on the type is stripped); entries are trimmed, identical duplicates dropped, the same type with different models rejected, and empty entries rejected. Any other phase rejects a multi-value list or an `@model` suffix with a 400. `phase` must be one of prd, plan-session, review, patch, deploy, dev-task.",
  request: {
    params: PhaseParamSchema,
    body: {
      content: {
        "application/json": { schema: PutAgentPhaseMethodologyBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Phase-methodology override upserted",
      content: {
        "application/json": { schema: PhaseMethodologyWrapperSchema },
      },
    },
    400: {
      description:
        "Bad request — invalid phase, or an invalid/disallowed subagentType list",
      ...jsonError,
    },
    404: { description: "Agent not found", ...jsonError },
  },
});

const deletePhaseMethodologyRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/phase-methodology/{phase}",
  summary: "Remove a phase's subagent-type override",
  description:
    "Removes the agent's override for one pipeline phase. A template-sourced row is tombstoned (`enabled: false`, `rowSource: custom`) so a later template reconcile does not re-add it; a custom row is deleted. Returns 404 when the agent has no row for the phase.",
  request: { params: PhaseParamSchema },
  responses: {
    204: { description: "Override removed or tombstoned" },
    404: { description: "Agent or phase override not found", ...jsonError },
  },
});

const pushWorkQueueSnapshotRoute = createRoute({
  method: "post",
  path: "/agents/{id}/work-queue",
  summary: "Push a work-queue snapshot",
  description:
    "Upserts the agent's single ranked work-queue snapshot (tasks/PRs across pipeline phases), overwriting any prior snapshot — there is no history.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: PushWorkQueueSnapshotBodySchema },
      },
    },
  },
  responses: {
    200: {
      description:
        "Snapshot upserted (overwrites any prior snapshot for this agent)",
      content: {
        "application/json": { schema: WorkQueueSnapshotWrapperSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
  },
});

const getWorkQueueSnapshotRoute = createRoute({
  method: "get",
  path: "/agents/{id}/work-queue",
  summary: "Get the latest work-queue snapshot",
  description:
    "Returns the most recently pushed work-queue snapshot, or 404 if the agent has never pushed one.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Latest work-queue snapshot",
      content: {
        "application/json": { schema: WorkQueueSnapshotWrapperSchema },
      },
    },
    404: { description: "No snapshot pushed yet", ...jsonError },
  },
});

/** `from`/`to` plus the DTA-9.2 `command` selector (default dev-task). */
const adherenceQuerySchema = cronRunStatsQuerySchema.extend({
  command: z
    .enum(ADHERENCE_COMMANDS as [string, ...string[]])
    .optional()
    .openapi({
      example: "patch",
      description:
        "Command to score by phase: `dev-task` (default; output unchanged), `patch`, `review` or `merge`. Patch is scored against its required-steps table by the path each run took (review or CI); review is scored against review.json (Step 7 dispatch, Step 11b PR-record completion); merge is scored against merge.json (every step self-reported via `[step-ran:N]` lines in the closing message; no line reads unmeasured, never skipped).",
    }),
});

/** Detailed route only: adds the per-item lookup and an account filter. */
const detailedAdherenceQuerySchema = adherenceQuerySchema.extend({
  itemId: z.string().min(1).optional().openapi({
    example: "T-1.2",
    description:
      "Task id or PR record id. Limits the report to that item's runs and adds `itemRuns`: one row per run, oldest first, covering dev-task, review and patch runs unless `command` is set (then only that command's rows). Runs merge into one row only when they share a session id (a stalled run and its resume); separate review passes, patch runs, or a re-run in a new session each get their own row with their own `runId`, `startedAt`, `steps` and gate match. A step proven by the task or PR record as a whole (verification checks, PR-record completion) cannot be tied to one run, so on an item with several rows it reads `unmeasured`, never `skipped`. The rates, counts and gate totals still merge every run of an item as before. Rows are shaped as follows: with `runId`, `command`, `startedAt`, `pr` when known, `state` (`counted`, `did nothing` or `exempt`), the required `steps` (`ran`, `skipped` or `unmeasured`; a skipped step carries a `reason`: a step with no stated or step-specific one shows the run's skip reason, the stored `skip-reason:...` tag of its gate record (source `run-skip`, ahead of a task blocked reason); with none stated or stored, `no reason given` when the run has a gate record or closing-message event and `not recorded` when it has neither) and, for did-nothing and exempt runs, the stored `reason`. Did-nothing runs come from a separate read and are not counted in any rate; an exempt run is a scored run whose gate record is exempt, keeps its `steps` and is counted in the rates as before.",
  }),
  itemRuns: z.enum(["all"]).optional().openapi({
    description:
      "`all` adds `itemRuns` for every run in the window, in the shape the `itemId` lookup returns (one row per run; only runs sharing a session id merge). Ignored when `itemId` is set. Without `itemId`, this read also accepts a platform key (`platform.read` or `platform.ops`); every other read of this route stays admin-only.",
  }),
  accountId: z.string().min(1).optional().openapi({
    example: "acct_123",
    description:
      "Only runs of this account's agents, and task-store reads narrowed to it. Omitted = every account.",
  }),
});

const adherenceRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/adherence",
  summary: "Get dev-task adherence report",
  description:
    "Admin-only, except that `itemRuns=all` without `itemId` (the all-runs read) also accepts a platform key (`platform.read` or `platform.ops`). Per dev-task run, compares skill-usage subagent dispatches against the required-steps table and reports per-step ran/skipped, with per-step adherence rates overall, per variant (contextFingerprint) and per commandVariant (default vs alternate). Rates cover task-bearing runs only (dispatched against a work item); `counts` separates them from silent no-ready-task ticks. A dispatch proves a step started, not that it was done well. Each series also carries `outcomes` (DTA-8.2): PRs, mean patch/review cycles, share of tasks with 0 and 2+ patch cycles, CI first-pass rate and mean ciFixAttempts, computed over tasks whose runs all used one arm; tasks that ran in more than one commandVariant are excluded and reported as `counts.mixedTasks`. Each series also carries `cost` (DTA-9.3): mean cost per run and token totals summed from the run's model breakdown (arm series exclude mixed-arm tasks; overall keeps every run). Each series also carries `effort`: mean turns, mean duration (completedAt - startedAt, ms) and mean first-turn context tokens (baselineContextTokens), each as `{n, missing, mean}` where runs lacking a value (unrecorded turns, unfinished run, resumed run with no baseline) are excluded from the mean and counted in `missing`; merged stalled/resumed runs sum turns and duration, and arm series use the same single-arm filter as `cost`. The response also carries `abVerdict`, next to `byCommandVariant`: a default-vs-alternate verdict per metric (adherence rate, patch cycles, mean turns, mean first-turn context tokens, cost per run) over single-arm tasks. Each metric is `insufficient-data` unless both arms have at least 20 runs (and 20 contributing values for that metric) and, for the relative metrics, the default mean is nonzero (a zero baseline makes the relative change undefined); otherwise it is `regression` (significant and past the bar: adherence down 10 points, or patch cycles/turns/context/cost up 20% relative to default), `improvement` (significant, better direction) or `no-regression-detected-within-MDE`. Every metric reports the minimum detectable effect at 80% power (two-sided alpha 0.05, normal approximation; two-proportion z-test for adherence, Welch z-test on means otherwise) so a small trial cannot read as no difference; the wording never states that quality is unchanged. No LLM judge, no new data sources. With `command=patch`, each series also carries `patchGuardrails` — repeat-patch rate (patched again after a push), CI-green-after-patch rate (a proxy: patched PRs with no CI failure recorded) and mean patch cycles over single-arm PRs — and `counts.mixedPrs` reports PRs that ran in both arms. With `command=review`, each series also carries `reviewGuardrails` over single-arm PRs reviewed at least once — repeat-review rate (reviewCycles > 1), clean-first-pass-approve rate (reviewCycles == 1 and reviewState approved; a proxy, since the PR record keeps no per-review history) and mean review cycles — and `counts.mixedPrs` reports PRs that ran in both arms. Note: repeat-review rate may be confounded by the known false-positive in the unaddressed-findings gate (tracked in DTA-11.1) until that ships — a PR can show as needing re-review because of that gate, not because the review itself was wrong. For `command=dev-task` (default) and `command=review`, the report also carries `gate`: the recorded required-dispatch gate outcomes, read from the task-store gate events (task events for dev-task, PR events for review; the latest event wins) over task-bearing runs only. `gate.counts` is `{pass, miss, exempt, unrecorded}`; a run with no gate event, or whose events could not be fetched, is `unrecorded` and is never counted as pass. `gate.missRate` is miss / (pass + miss), null when that denominator is 0 (exempt and unrecorded are excluded). `gate.byPhase[]` and `gate.byAgent[]` (keyed by the cron run's agentId) carry the same `counts` and `missRate`. `gate.verifier` reports separately `ran` (the run dispatched shipwright:finding-verifier at least once), `notRan` and `multiReviewerRuns` (runs with more than one reviewer dispatch); it never changes pass or miss. The report only aggregates what the gate recorded; the required dispatch types are defined by the required-steps JSON, not here. `command=patch` carries no `gate`. With `command=review` the report also carries `postedComments` (adherence-platform 3.4): `rows[]`, one per run, scoring the review pass recorded in the task store (no GitHub request) — `comment.status` is `ran` when a pass was recorded with a verdict, by every configured reviewer, and every posted finding carries a comment id, `flagged` (in `flags[]`: `verdict`, `reviewers`, `commentId`) when the pass has gaps; the verdict-line wording, `Reviewers:` roster block and `Risk:` line live only in the posted body and read `unmeasured` — plus `reviewers[]` (type, model from run telemetry, dispatched, posted findings naming the reviewer) and `findingCount` (posted findings); `summary` counts posted and adherent runs and flags per check. Runs with no recorded review pass are `posted: false` with `comment.status` `unmeasured`. A run whose record was lost (`completedAt` null and no skill usage: cut off by an agent restart, or still running) is never scored as skipping a step. For dev-task, when any row of a task has a lost record, a dispatch-proven step with no dispatch in the surviving rows reads `unmeasured`; for review and patch the lost rows are ignored and the item is judged on its completed rows, or reads `unmeasured` when it has none. A run held back only by that is counted in `counts.notJudgedRuns` and left out of `runs`, `adherentRuns` and the rates; a run with another mandatory step really skipped stays non-adherent. A cut-off run (`completedAt` null with skill usage) counts its recorded dispatches as ran; while it is the item's latest run (lost rows aside) it is held the same way for dev-task, review and patch, and once a later run completes missing steps are judged as usual. Per-item rows show a lost or cut-off row's missing dispatch-proven steps as `unmeasured` with reason `run did not finish; no record` (a line the run stated for the step is shown instead, source `self-reported`); a cut-off review row also shows an unreached 11b as `unmeasured`. Review Step 7 is judged against the reviewer list in force when the review ran: each recorded pass is matched to the gate event recorded on its PR record (run id first, then time), and the types recorded missing on any pass and not dispatched in any recorded pass of the item are the misses; with no recorded `pass` or `miss`, every current type dispatched reads `ran`, no reviewer dispatched reads `skipped`, and anything between reads `unmeasured` (the list at the time is not known; the run is not judged, counted in `counts.notJudgedRuns`, and a per-item row shows reason `reviewer list at the time is not known`). Optional `from`/`to` ISO datetime params bound startedAt. Optional `command` (`dev-task` default, `patch` or `review`) selects which phase to score: review runs are scored against the review required-steps table (Step 7 reviewer dispatch and Step 11b PR-record completion measured, other steps unmeasured); patch runs are scored against the patch required-steps table by the path the run took, known from its stated steps and the PR record's writes in the run window (review: 5a.6b or 5a.7 stated, or a finding the patch run resolved; CI: 6b.6 stated, or a patch write that changed the CI failure). The fix dispatch of a path (5b review, 6c CI) reads `ran` when the run dispatched an agent for each path it took, `skipped` only when that was its one path and it pushed a commit with no dispatch, and `unmeasured` otherwise; 4c.5 reads `ran` when a patch write falls in the window and the run is not known to be review-only or CI-only, else `unmeasured`, never `skipped`; the claim steps (5a.6 review, 6b.5 CI) read `ran` on their path when a patch claim covers the run (taken in the run window, or still held at its start: the last claim, release, patch or complete write before it, no older than the 65-minute claim TTL); the PR upserts read `ran` on their path when a patch write falls in the window (5c.5 review, also from a finding the patch run resolved in it; 6d.5 CI; on a run that took both paths, 6d.5 needs a patch write that changed the CI failure fields and 5c.5 one that did not, or a resolved finding); these four read `unmeasured` otherwise, never `skipped`; self-reported steps read `ran` when stated, else `unmeasured`; other steps are unmeasured. Patch runs are grouped by commandVariant, with `command` echoed in the response.",
  request: {
    query: detailedAdherenceQuerySchema,
  },
  responses: {
    200: {
      description: "Dev-task adherence report",
      content: {
        "application/json": { schema: z.record(z.string(), z.unknown()) },
      },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden — requires admin scope", ...jsonError },
    404: { description: "Adherence reporting not configured", ...jsonError },
  },
});

const adherenceSummaryQuerySchema = z.object({
  accountId: z.string().min(1).optional().openapi({
    example: "acct_123",
    description:
      "Account to summarise. An account caller may only ask for their own account (omitted = their own). A platform admin or the metrics service key may ask for any account; omitted = every account.",
  }),
  from: z.string().datetime().optional().openapi({
    example: "2026-01-01T00:00:00.000Z",
    description: "Inclusive start of the window (bounds run startedAt).",
  }),
  to: z.string().datetime().optional().openapi({
    example: "2026-02-01T00:00:00.000Z",
    description: "Exclusive end of the window.",
  }),
});

const AdherenceSummaryStepSchema = z
  .object({
    stepNumber: z.string(),
    title: z.string(),
    proofKind: z.enum([
      "dispatch",
      "apiCall",
      "taskStoreState",
      "selfReported",
      "unmeasured",
    ]),
    followed: z.number().int(),
    skipped: z.number().int(),
    skippedWithReason: z.number().int(),
    skippedNoReason: z.number().int().openapi({
      description:
        "Skips with no reason given or not recorded. A reason the run stated itself counts in `skippedWithReason`, not here.",
    }),
    skippedNoReasonGiven: z.number().int().openapi({
      description:
        "The part of `skippedNoReason` where the run has a gate record or a closing-message event and neither has a line for the step.",
    }),
    skippedNotRecorded: z.number().int().openapi({
      description:
        "The part of `skippedNoReason` where the run has neither a gate record nor a closing-message event. With `skippedNoReasonGiven` it sums to `skippedNoReason`.",
    }),
    skippedWithReasonBySource: z.record(z.string(), z.number().int()),
    unmeasured: z.number().int(),
  })
  .openapi("AdherenceSummaryStep");

const AdherenceCommandSummarySchema = z
  .object({
    command: z.enum(["dev-task", "review", "patch", "merge"]),
    runs: z.number().int(),
    adherentRuns: z.number().int(),
    notJudgedRuns: z.number().int(),
    steps: z.array(AdherenceSummaryStepSchema),
    truncated: z.literal(true).optional(),
  })
  .openapi("AdherenceCommandSummary");

const AdherenceSummarySchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    accountId: z.string().nullable(),
    commands: z.array(AdherenceCommandSummarySchema),
    truncated: z.literal(true).optional(),
  })
  .openapi("AdherenceSummary");

const adherenceSummaryRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/adherence-summary",
  summary: "Get the summarised, account-scoped adherence report",
  description:
    "Per command (dev-task, review, patch): `runs` judged (task-bearing runs started in the window, not counting `notJudgedRuns`), `adherentRuns` (runs that followed every measured, mandatory step), `notJudgedRuns` (runs counted as neither adherent nor non-adherent because a run's record was lost (it never completed and has no skill usage, so its dispatches are unknown) or, for a review, because the reviewer list in force when it ran is not known (no recorded gate event and only some of the current reviewer types dispatched)) and, per required step, `title`, `proofKind` (dispatch, apiCall, taskStoreState, selfReported or unmeasured) and the counts `followed`, `skipped` (split into `skippedWithReason`, with `skippedWithReasonBySource` giving the count per reason source, and `skippedNoReason`: no reason given or not recorded; the two sum to `skipped`. `skippedNoReason` is split again into `skippedNoReasonGiven` (a gate record or closing-message event matched the run and has no line for the step) and `skippedNotRecorded` (neither), which sum to it. Reasons a run stated itself count as `self-reported`: for dev-task and review they are read from the run's gate record first (task events for dev-task, PR events for review) and, when it has no line for the step, from the run's closing-message event; for patch from its PR closing-message event). A dev-task or review step with no stated or step-specific reason in a run that stopped early counts under `run-skip`, from the `skip-reason:...` tag its gate record stores) and `unmeasured` (runs where the step could not be measured). Returns no per-run rows; the detailed per-run report stays on GET /agents/all/cron-runs/adherence. The window's task-store facts are read once per command in bulk, so the request count does not grow with the number of runs; `truncated: true` is set when that read hit its page cap and some runs were scored unenriched. Authorisation: an account caller is held to their own account (a request for another account is refused with 403); a platform admin may ask for any account, or every account by omitting `accountId`; the metrics service key (platform.read) is accepted and is trusted to pass the viewer's account. A dispatch proves a step started, not that it was done well. Not on the MCP allowlist.",
  request: {
    query: adherenceSummaryQuerySchema,
  },
  responses: {
    200: {
      description: "Summarised adherence per command",
      content: { "application/json": { schema: AdherenceSummarySchema } },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — the account is not one the caller may see",
      ...jsonError,
    },
    404: { description: "Adherence reporting not configured", ...jsonError },
  },
});

const adherenceTrendQuerySchema = adherenceSummaryQuerySchema.extend({
  bucket: z.enum(["day", "week"]).optional().openapi({
    example: "week",
    description:
      "Bucket width by run startedAt (UTC). `week` (default) starts on Monday (ISO); the bucket key is its start date.",
  }),
  repo: z.string().min(1).optional().openapi({
    example: "org/repo",
    description:
      "Only runs of this repo (`org/repo`, from the run's task or PR). Runs whose repo is unknown are excluded when set.",
  }),
  command: z
    .enum(ADHERENCE_COMMANDS as [string, ...string[]])
    .optional()
    .openapi({
      example: "dev-task",
      description:
        "One command only (dev-task, review, patch or merge). Omitted = dev-task, review and patch.",
    }),
  agent: z.string().min(1).optional().openapi({
    example: "agent_123",
    description: "Only runs of this agent id.",
  }),
});

const AdherenceTrendBucketSchema = z
  .object({
    bucketStart: z.string().openapi({ example: "2026-01-05" }),
    runs: z.number().int(),
    adherentRuns: z.number().int(),
    notJudgedRuns: z.number().int(),
    rate: z.number().nullable().openapi({
      description: "adherentRuns / runs; null when runs is 0.",
    }),
    steps: z.array(AdherenceSummaryStepSchema),
  })
  .openapi("AdherenceTrendBucket");

const AdherenceTrendCommandSchema = z
  .object({
    command: z.enum(["dev-task", "review", "patch", "merge"]),
    buckets: z.array(AdherenceTrendBucketSchema),
    truncated: z.literal(true).optional(),
  })
  .openapi("AdherenceTrendCommand");

const AdherenceTrendSchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    accountId: z.string().nullable(),
    bucket: z.enum(["day", "week"]),
    repo: z.string().nullable(),
    agent: z.string().nullable(),
    commands: z.array(AdherenceTrendCommandSchema),
    truncated: z.literal(true).optional(),
  })
  .openapi("AdherenceTrend");

const adherenceTrendRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/adherence-trend",
  summary: "Get the summarised adherence report bucketed by day or week",
  description:
    "The adherence-summary counts per command, split into `bucket` (day or week, default week) time buckets by run startedAt (UTC; weeks start Monday; the bucket key is the start date). Per bucket: `runs` judged, `adherentRuns`, `notJudgedRuns`, `rate` (adherentRuns / runs, null when runs is 0) and per required step `followed`, `skipped` and `unmeasured` (same meaning and caveats as the summary). Only buckets with at least one run appear, oldest first. Optional filters: `repo` (runs of that repo), `command` (omitted = dev-task, review and patch) and `agent` (agent id). Returns no per-run rows. Authorisation is the same as GET /agents/all/cron-runs/adherence-summary: an account caller is held to their own account (another account is refused with 403); a platform admin or platform key (platform.read) may ask for any account. Not on the MCP allowlist.",
  request: {
    query: adherenceTrendQuerySchema,
  },
  responses: {
    200: {
      description: "Adherence per command and time bucket",
      content: { "application/json": { schema: AdherenceTrendSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — the account is not one the caller may see",
      ...jsonError,
    },
    404: { description: "Adherence reporting not configured", ...jsonError },
  },
});

const adherenceSkippedQuerySchema = adherenceSummaryQuerySchema.extend({
  command: z
    .enum(ADHERENCE_COMMANDS as [string, ...string[]])
    .optional()
    .openapi({
      example: "dev-task",
      description:
        "One command only (dev-task, review, patch or merge). Omitted = dev-task, review and patch.",
    }),
  repo: z.string().min(1).optional().openapi({
    example: "org/repo",
    description: "Only runs on a PR of this repo (`org/repo`).",
  }),
  agent: z.string().min(1).optional().openapi({
    example: "agent_123",
    description: "Only runs of this agent id.",
  }),
  limit: z.coerce.number().int().min(1).max(1000).optional().openapi({
    example: 100,
    description: "Page size (default 100, max 1000).",
  }),
  offset: z.coerce.number().int().min(0).optional().openapi({
    example: 0,
    description: "Rows to skip (default 0).",
  }),
});

const SkippedStepRowSchema = z
  .object({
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
  })
  .openapi("AdherenceSkippedStepRow");

const AdherenceSkippedSchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    accountId: z.string().nullable(),
    command: z.enum(["dev-task", "review", "patch", "merge"]).nullable(),
    repo: z.string().nullable(),
    agent: z.string().nullable(),
    total: z.number().int().openapi({
      description: "Rows matching the filters, before paging.",
    }),
    limit: z.number().int(),
    offset: z.number().int(),
    nextOffset: z.number().int().nullable().openapi({
      description: "Offset of the next page; null on the last page.",
    }),
    rows: z.array(SkippedStepRowSchema),
    truncated: z.literal(true).optional().openapi({
      description:
        "Set when the window's task-store facts could not be read in full, so rows may be missing or lack repo, PR and reason. Absent otherwise.",
    }),
  })
  .openapi("AdherenceSkipped");

const adherenceSkippedRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/adherence-skipped",
  summary: "List the skipped required steps of recent runs, paged",
  description:
    "The rows behind the metrics skipped-steps CSV export (which reads this route page by page), as JSON: one per skipped required step of a dev-task, review or patch run, plus one per unmeasured step that carries a reason (a line the run stated for it, source `self-reported`; else a run whose record was lost, a reviewer list not known, or review step 10.4 with no scan status stored). Each row has `command`, `runId`, `startedAt`, `repo` and `prNumber` (null when unknown), `stepNumber`, `title`, `status` (`skipped` or `unmeasured`), `reason` and `reasonSource`. Rows are ordered by command (dev-task, review, patch) then run, oldest first, and come from the same row builder as the CSV. The window's task-store facts are read in bulk, so task-store requests do not grow with the number of runs; `truncated: true` means those facts could not be read in full, so rows may be missing or lack repo, PR and reason. Filters: `from`/`to` (run startedAt), `command`, `repo` (the run's PR repo), `agent` (agent id) and `accountId`. Paged with `limit` (default 100, max 1000) and `offset`; the response carries `total` and `nextOffset` (null on the last page). Authorisation is the same as GET /agents/all/cron-runs/adherence-summary: an account caller is held to their own account (another account is refused with 403); a platform admin or platform key (platform.read) may ask for any account. Not on the MCP allowlist.",
  request: {
    query: adherenceSkippedQuerySchema,
  },
  responses: {
    200: {
      description: "A page of skipped-step rows",
      content: { "application/json": { schema: AdherenceSkippedSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — the account is not one the caller may see",
      ...jsonError,
    },
    404: { description: "Adherence reporting not configured", ...jsonError },
  },
});

const adherenceRunsQuerySchema = adherenceSummaryQuerySchema.extend({
  itemId: z.string().min(1).openapi({
    example: "T-1.2",
    description: "Task id or PR record id.",
  }),
  command: z
    .enum(ADHERENCE_COMMANDS as [string, ...string[]])
    .optional()
    .openapi({
      example: "patch",
      description:
        "One command only (dev-task, review, patch or merge). Omitted = dev-task, review and patch.",
    }),
});

const ItemRunStepSchema = z
  .object({
    stepNumber: z.string(),
    title: z.string(),
    status: z.enum(["ran", "skipped", "unmeasured"]),
    proofKind: z.literal("selfReported").optional().openapi({
      description:
        "`selfReported` when the step's proof is the run's own `[step-ran:<id>]` statement; absent for recorded proof.",
    }),
    reason: z.string().optional(),
    reasonSource: z.string().optional(),
  })
  .openapi("AdherenceItemRunStep");

const ItemRunRowSchema = z
  .object({
    runId: z.string(),
    command: z.enum(["dev-task", "review", "patch", "merge"]),
    startedAt: z.string().nullable(),
    pr: z
      .object({ repo: z.string().nullable(), number: z.number().int() })
      .nullable(),
    state: z.enum(["counted", "did nothing", "exempt"]),
    steps: z.array(ItemRunStepSchema),
    reason: z.string().optional(),
    reasonSource: z.string().optional(),
    gateMatch: z.enum(["runId", "time"]).optional(),
    closingMessage: z.string().optional(),
    docsSkipReason: z.string().optional(),
    specComplianceResult: z.unknown().optional(),
    ciGateResult: z.string().optional(),
  })
  .openapi("AdherenceItemRun");

const AdherenceItemRunsSchema = z
  .object({
    itemId: z.string(),
    accountId: z.string().nullable(),
    command: z.enum(["dev-task", "review", "patch", "merge"]).nullable(),
    runs: z.array(ItemRunRowSchema),
  })
  .openapi("AdherenceItemRuns");

const adherenceRunsRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/adherence-runs",
  summary: "List every adherence run on one task or PR",
  description:
    "Every dev-task, review and patch run on one task or PR (`itemId`: a task id or PR record id), oldest first, each with its required steps: `status` (`ran`, `skipped` or `unmeasured`), `proofKind` (`selfReported` when the step is proven by the run's own statement) and, for a skipped step, the stored `reason` with its `reasonSource` (a step with no stated or step-specific one shows the run's skip reason, the stored `skip-reason:...` tag of its gate record, source `run-skip`, ahead of a task blocked reason; with none, `no reason given` when the run has a gate record or closing-message event and `not recorded` when it has neither; a run's own stated line is read from its gate record first, then its closing-message event; an `unmeasured` review step 10.4 carries `no scan status stored`). An `unmeasured` step the run stated a line for carries that line, source `self-reported`, ahead of any other reason; no other stored reason attaches to it. Rows carry `runId`, `command`, `startedAt`, `pr` when known and `state` (`counted`, `did nothing` or `exempt`); did-nothing and exempt runs carry the stored `reason`. This is the per-item lookup of GET /agents/all/cron-runs/adherence (`itemId`), whose admin-only access rule is unchanged; this read returns just the runs, with no rates. Optional `command`, `from`/`to` and `accountId`. Authorisation is the same as GET /agents/all/cron-runs/adherence-summary: an account caller is held to their own account (another account is refused with 403); a platform admin or platform key (platform.read) may ask for any account. Not on the MCP allowlist.",
  request: {
    query: adherenceRunsQuerySchema,
  },
  responses: {
    200: {
      description: "Every run on the item with each step's result",
      content: { "application/json": { schema: AdherenceItemRunsSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — the account is not one the caller may see",
      ...jsonError,
    },
    404: { description: "Adherence reporting not configured", ...jsonError },
  },
});

const adherenceCompareQuerySchema = z.object({
  accountId: adherenceSummaryQuerySchema.shape.accountId,
  from: z.string().datetime().openapi({
    example: "2026-01-15T00:00:00.000Z",
    description:
      "Inclusive start of the period to compare (bounds run startedAt).",
  }),
  to: z.string().datetime().openapi({
    example: "2026-01-29T00:00:00.000Z",
    description:
      "Exclusive end of the period to compare; must be after `from`.",
  }),
  baselineFrom: z.string().datetime().optional().openapi({
    example: "2026-01-01T00:00:00.000Z",
    description:
      "Inclusive start of the baseline period. Omitted = `from` minus the length of the period.",
  }),
  baselineTo: z.string().datetime().optional().openapi({
    example: "2026-01-15T00:00:00.000Z",
    description:
      "Exclusive end of the baseline period; must be after `baselineFrom`. Omitted = `from`.",
  }),
  command: z
    .enum(ADHERENCE_COMMANDS as [string, ...string[]])
    .optional()
    .openapi({
      example: "dev-task",
      description:
        "The command to compare (dev-task, review, patch or merge). Omitted = dev-task.",
    }),
  repo: z.string().min(1).optional().openapi({
    example: "org/repo",
    description:
      "Only runs of this repo (`org/repo`, from the run's task or PR). Runs whose repo is unknown are excluded when set.",
  }),
  agent: z.string().min(1).optional().openapi({
    example: "agent_123",
    description: "Only runs of this agent id.",
  }),
  minRuns: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .openapi({
      example: COMPARE_MIN_RUNS_DEFAULT,
      description: `Runs each period needs before steps and splits are returned (default ${COMPARE_MIN_RUNS_DEFAULT}).`,
    }),
});

const AdherenceComparePeriodSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    runs: z.number().int(),
    adherentRuns: z.number().int(),
    notJudgedRuns: z.number().int(),
    rate: z.number().nullable().openapi({
      description: "adherentRuns / runs; null when runs is 0.",
    }),
  })
  .openapi("AdherenceComparePeriod");

const AdherenceCompareStepPeriodSchema = z
  .object({
    skipped: z.number().int(),
    share: z.number().nullable().openapi({
      description:
        "Skipped share of measured results: skipped / (followed + skipped); null when the step was never measured.",
    }),
  })
  .openapi("AdherenceCompareStepPeriod");

const AdherenceCompareReasonsSchema = z
  .object({
    bySource: z.array(
      z.object({
        source: z.string(),
        count: z.number().int(),
        reasons: z.array(
          z.object({ reason: z.string(), count: z.number().int() }),
        ),
      }),
    ),
    noReason: z.number().int(),
    noReasonGiven: z.number().int().openapi({
      description:
        "The part of `noReason` where the run has a gate record or a closing-message event and neither has a line for the step.",
    }),
    notRecorded: z.number().int().openapi({
      description:
        "The part of `noReason` where the run has neither. With `noReasonGiven` it sums to `noReason`.",
    }),
    noReasonShare: z.number().nullable(),
    examples: z.array(
      z.object({
        runId: z.string(),
        itemId: z.string().nullable(),
        repo: z.string().nullable(),
        agentId: z.string().nullable(),
        startedAt: z.string().nullable(),
        reason: z.string().nullable(),
        reasonSource: z.string().nullable(),
      }),
    ),
  })
  .openapi("AdherenceCompareReasons");

const AdherenceCompareStepSchema = z
  .object({
    stepNumber: z.string(),
    title: z.string(),
    proofKind: AdherenceSummaryStepSchema.shape.proofKind,
    current: AdherenceCompareStepPeriodSchema,
    baseline: AdherenceCompareStepPeriodSchema,
    shareChange: z.number().nullable(),
    contribution: z.number().openapi({
      description:
        "Change in skipped count per run (current minus baseline); steps are ordered by it, largest first.",
    }),
    reasons: AdherenceCompareReasonsSchema.optional().openapi({
      description: "Worsened steps only (contribution > 0).",
    }),
  })
  .openapi("AdherenceCompareStep");

const AdherenceCompareSplitCountsSchema = z.object({
  runs: z.number().int(),
  adherentRuns: z.number().int(),
  rate: z.number().nullable(),
});

const AdherenceCompareSplitRowSchema = z
  .object({
    key: z.string(),
    current: AdherenceCompareSplitCountsSchema,
    baseline: AdherenceCompareSplitCountsSchema,
    rateChange: z.number().nullable(),
  })
  .openapi("AdherenceCompareSplitRow");

const AdherenceCompareSchema = z
  .object({
    command: z.enum(["dev-task", "review", "patch", "merge"]),
    accountId: z.string().nullable(),
    repo: z.string().nullable(),
    agent: z.string().nullable(),
    minRuns: z.number().int(),
    enoughData: z.boolean(),
    current: AdherenceComparePeriodSchema,
    baseline: AdherenceComparePeriodSchema,
    change: z.object({
      rate: z.number().nullable(),
      runs: z.number().int(),
    }),
    steps: z.array(AdherenceCompareStepSchema).optional(),
    splits: z
      .object({
        byRepo: z.array(AdherenceCompareSplitRowSchema),
        byAgent: z.array(AdherenceCompareSplitRowSchema),
        byCommandVariant: z.array(AdherenceCompareSplitRowSchema),
        byPluginVersion: z.array(AdherenceCompareSplitRowSchema),
      })
      .optional(),
    truncated: z.literal(true).optional(),
  })
  .openapi("AdherenceCompare");

const adherenceCompareRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/adherence-compare",
  summary: "Compare one command's adherence across two periods",
  description:
    "Compares one `command` (default dev-task) over the period [`from`, `to`) and a baseline period (`baselineFrom`/`baselineTo`; default the period of the same length just before `from`). Returns each period's `runs`, `adherentRuns`, `notJudgedRuns` and `rate`, and their `change`. When either period has fewer than `minRuns` runs (default 20), `enoughData` is false and only those counts are returned. Otherwise `steps` lists every required step with its skipped count and skipped share (of measured results) per period, ordered by `contribution` (change in skipped count per run, largest first); a worsened step (contribution > 0) carries its current-period reasons grouped by source with counts, the number and share with no reason (`noReason`, split into `noReasonGiven` for runs with a gate record or closing-message event and `notRecorded` for runs with neither), and up to ten example runs. `splits` gives the rate per period by repo, agent, command variant and plugin version, over runs where the value is recorded, largest drop first. Optional filters: `repo` and `agent`. Authorisation is the same as GET /agents/all/cron-runs/adherence-summary: an account caller is held to their own account (another account is refused with 403); a platform admin or platform key (platform.read) may ask for any account. Not on the MCP allowlist.",
  request: {
    query: adherenceCompareQuerySchema,
  },
  responses: {
    200: {
      description: "The two periods compared",
      content: { "application/json": { schema: AdherenceCompareSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — the account is not one the caller may see",
      ...jsonError,
    },
    404: { description: "Adherence reporting not configured", ...jsonError },
  },
});

const RunsSummaryTokensSchema = z.object({
  input: z.number().int(),
  output: z.number().int(),
  cacheRead: z.number().int(),
  cacheCreation: z.number().int(),
  total: z.number().int(),
});

const runsSummaryGroupShape = {
  runs: z.number().int(),
  costUsd: z.number(),
  tokens: RunsSummaryTokensSchema,
  durationMs: z.number().int(),
};

const RunsSummarySchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    accountId: z.string().nullable(),
    totals: z.object(runsSummaryGroupShape),
    byCommand: z.array(
      z.object({ command: z.string(), ...runsSummaryGroupShape }),
    ),
    byAgent: z.array(
      z.object({ agentId: z.string(), ...runsSummaryGroupShape }),
    ),
    byDay: z.array(z.object({ day: z.string(), ...runsSummaryGroupShape })),
    truncated: z.literal(true).optional(),
  })
  .openapi("RunsSummary");

const runsSummaryRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/summary",
  summary: "Get runs, cost, tokens and duration by command, agent and day",
  description:
    "Cron runs started in the window (`from` inclusive, `to` exclusive; skipped ticks are not runs), as `totals` and grouped `byCommand` (the dispatching phase cron's name, or the top-level cron's name when a run has no phase cron), `byAgent` and `byDay` (UTC day of start). Each group carries `runs`, `costUsd` and `tokens` (summed over the run's per-model breakdown) and `durationMs` (completedAt - startedAt; runs that never completed add none). Cron runs carry no repo, so there is no repo filter. `truncated: true` is set when the read hit its row cap. Authorisation matches the adherence summary: an account caller is held to their own account (another account is refused with 403); a platform admin may ask for any account, or every account by omitting `accountId`; the metrics service key (platform.read) is accepted and is trusted to pass the viewer's account. Not on the MCP allowlist.",
  request: { query: adherenceSummaryQuerySchema },
  responses: {
    200: {
      description: "Runs summary",
      content: { "application/json": { schema: RunsSummarySchema } },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — the account is not one the caller may see",
      ...jsonError,
    },
    404: { description: "Run summaries not configured", ...jsonError },
  },
});

const selfAdherenceRoute = createRoute({
  method: "get",
  path: "/agents/{id}/adherence",
  summary: "Get this agent's dev-task adherence report",
  description:
    "Self-serve variant of the fleet-wide dev-task adherence report, scoped to the agent in the path. Access is gated by the generic agent-route auth (an agent's own bearer token, an admin, or a member session) — no admin scope required. Same report shape and optional `from`/`to`/`command` params as GET /agents/all/cron-runs/adherence.",
  request: {
    params: AgentIdParamSchema,
    query: adherenceQuerySchema,
  },
  responses: {
    200: {
      description: "Dev-task adherence report for this agent's runs only",
      content: {
        "application/json": { schema: z.record(z.string(), z.unknown()) },
      },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
    404: {
      description: "Adherence reporting not configured, or agent not found",
      ...jsonError,
    },
  },
});

// ─── App factory ──────────────────────────────────────────────────────────────

export function createCodingAdminApiApp(
  deps: CodingAdminApiDeps,
): OpenAPIHono<AdminAuthEnv> {
  const {
    agentService,
    agentPhaseMethodologyService,
    agentWorkQueueService,
    adherenceService,
    runsSummaryService,
    agentTokenService,
    agentMemberService,
    sessionSecret,
    adminApiKeys,
    sentryClient,
    pool,
  } = deps;
  const callerScopeResolver =
    deps.callerScopeResolver ??
    memberOnlyCallerScopeResolver(agentMemberService);

  const app = createAdminApiHono(sentryClient, pool);

  const authMiddleware = createAdminAuthMiddleware({
    sessionSecret,
    agentTokenService,
    adminApiKeys,
    agentMemberService,
    callerScopeResolver,
    toolsTokenPolicy: CODING_TOOLS_TOKEN_POLICY,
    runtimeTokenPolicy: CODING_RUNTIME_TOKEN_POLICY,
  });
  // Skips when an earlier middleware in this request (the platform API's
  // `/agents/*` auth, same deps) already authenticated the caller.
  const auth: MiddlewareHandler<AdminAuthEnv> = (c, next) =>
    c.get("caller") !== undefined ? next() : authMiddleware(c, next);

  // Scoped to this app's own paths — a sub-app mounted at "/" shares the root
  // router, so a broader pattern would also run in front of platform routes.
  app.use("/agents/:id/phase-methodology", auth);
  app.use("/agents/:id/phase-methodology/:phase", auth);
  app.use("/agents/all/cron-runs/adherence", auth);
  app.use("/agents/:id/adherence", auth);
  app.use("/agents/all/cron-runs/adherence-summary", auth);
  app.use("/agents/all/cron-runs/adherence-trend", auth);
  app.use("/agents/all/cron-runs/adherence-skipped", auth);
  app.use("/agents/all/cron-runs/adherence-runs", auth);
  app.use("/agents/all/cron-runs/adherence-compare", auth);
  app.use("/agents/all/cron-runs/summary", auth);
  app.use("/agents/:id/work-queue", auth);

  // ─── Phase Methodology ───────────────────────────────────────────────────────

  // GET /agents/:id/phase-methodology — list phase-methodology overrides
  app.openapi(listPhaseMethodologyRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    if (!(await agentService.exists(agentId))) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const rows = await agentPhaseMethodologyService.listAll(agentId);
    return c.json(
      { phaseMethodology: rows.map(serializePhaseMethodology) },
      200,
    );
  });

  // PUT /agents/:id/phase-methodology/:phase — upsert a phase's override
  app.openapi(putPhaseMethodologyRoute, async (c) => {
    const { id: agentId, phase } = c.req.valid("param");
    if (!(await agentService.exists(agentId))) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const body = c.req.valid("json");
    const row = await agentPhaseMethodologyService.upsert(
      agentId,
      phase,
      normalizeSubagentList(phase, body.subagentType),
    );
    return c.json({ phaseMethodology: serializePhaseMethodology(row) }, 200);
  });

  // DELETE /agents/:id/phase-methodology/:phase — remove a phase's override
  app.openapi(deletePhaseMethodologyRoute, async (c) => {
    const { id: agentId, phase } = c.req.valid("param");
    if (!(await agentService.exists(agentId))) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    await agentPhaseMethodologyService.remove(agentId, phase);
    return c.body(null, 204);
  });

  // ─── Dev-task adherence ────────────────────────────────────────────────────

  // GET /agents/all/cron-runs/adherence — per-step dev-task adherence
  app.openapi(adherenceRoute, async (c) => {
    const { from, to, command, itemId, itemRuns, accountId } =
      c.req.valid("query");
    assertAdherenceAccess(codingPrincipalFromContext(c), {
      itemRuns,
      itemId,
    });
    if (!adherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    const report = await adherenceService.report(
      from,
      to,
      undefined,
      command as AdherenceCommand | undefined,
      {
        ...(itemId ? { itemId } : {}),
        ...(itemRuns === "all" ? { allItemRuns: true } : {}),
        scope: scopeFromAccountId(accountId),
      },
    );
    return c.json(report, 200);
  });

  // Account rule shared by every account-scoped adherence read: see
  // adherence-access-policy.ts.
  const ownAccountOf: OwnAccountResolver = async (email) => {
    const scope = await callerScopeResolver(email, false);
    return scope?.kind === "scoped" ? scope.accountId : null;
  };
  const resolveAdherenceScope = (
    c: Context<AdminAuthEnv>,
    requested: string | undefined,
  ): Promise<AccountScope> =>
    resolveAdherenceScopeFor(
      codingPrincipalFromContext(c),
      requested,
      ownAccountOf,
    );

  // GET /agents/all/cron-runs/adherence-summary — counts per command, no runs.
  app.openapi(adherenceSummaryRoute, async (c) => {
    const { accountId: requested, from, to } = c.req.valid("query");
    const scope = await resolveAdherenceScope(c, requested);
    if (!adherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    return c.json(
      await adherenceSummary(adherenceService, {
        from,
        to,
        scope,
      }),
      200,
    );
  });

  // GET /agents/all/cron-runs/adherence-trend — the summary per day/week bucket.
  app.openapi(adherenceTrendRoute, async (c) => {
    const { accountId: requested, command, ...rest } = c.req.valid("query");
    const scope = await resolveAdherenceScope(c, requested);
    if (!adherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    return c.json(
      await adherenceTrend(adherenceService, {
        ...rest,
        command: command as AdherenceCommand | undefined,
        scope,
      }),
      200,
    );
  });

  // GET /agents/all/cron-runs/adherence-skipped — the CSV's rows, paged.
  app.openapi(adherenceSkippedRoute, async (c) => {
    const { accountId: requested, command, ...rest } = c.req.valid("query");
    const scope = await resolveAdherenceScope(c, requested);
    if (!adherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    return c.json(
      await adherenceSkippedSteps(adherenceService, {
        ...rest,
        command: command as AdherenceCommand | undefined,
        scope,
      }),
      200,
    );
  });

  // GET /agents/all/cron-runs/adherence-runs — every run on one item.
  app.openapi(adherenceRunsRoute, async (c) => {
    const { accountId: requested, command, ...rest } = c.req.valid("query");
    const scope = await resolveAdherenceScope(c, requested);
    if (!adherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    return c.json(
      await adherenceItemRuns(adherenceService, {
        ...rest,
        command: command as AdherenceCommand | undefined,
        scope,
      }),
      200,
    );
  });

  // GET /agents/all/cron-runs/adherence-compare — one command, two periods.
  app.openapi(adherenceCompareRoute, async (c) => {
    const { accountId: requested, command, ...rest } = c.req.valid("query");
    try {
      comparePeriods(
        { from: rest.from, to: rest.to },
        { from: rest.baselineFrom, to: rest.baselineTo },
      );
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
    const scope = await resolveAdherenceScope(c, requested);
    if (!adherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    return c.json(
      await adherenceCompare(adherenceService, {
        ...rest,
        command: command as AdherenceCommand | undefined,
        scope,
      }),
      200,
    );
  });

  // GET /agents/all/cron-runs/summary — runs, cost, tokens, duration.
  app.openapi(runsSummaryRoute, async (c) => {
    const { accountId: requested, from, to } = c.req.valid("query");
    const scope = await resolveAdherenceScope(c, requested);
    if (!runsSummaryService) {
      return c.json({ error: "Run summaries not configured" }, 404);
    }
    return c.json(
      await runsSummaryService.summary({
        from,
        to,
        accountId: scopeAccountId(scope),
      }),
      200,
    );
  });

  // GET /agents/{id}/adherence — same report scoped to one agent.
  // No isAdmin check: the generic agent-route auth middleware already rejects
  // a bearer whose agentId doesn't match the path. Registered after the static
  // /agents/all/... route above.
  app.openapi(selfAdherenceRoute, async (c) => {
    if (!adherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    const { id: agentId } = c.req.valid("param");
    const { from, to, command } = c.req.valid("query");
    // Agent bearers and member sessions reach this route too, so the
    // task-store enrichment reads are held to the agent's own account.
    const agent = await agentService.getSummary(agentId);
    if (!agent?.accountId) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const report = await adherenceService.report(
      from,
      to,
      agentId,
      command as AdherenceCommand | undefined,
      { scope: accountScope(agent.accountId) },
    );
    return c.json(report, 200);
  });

  // ─── Work queue snapshot ───────────────────────────────────────────────────

  // POST /agents/:id/work-queue — push a snapshot (upserts the single row for
  // this agent, overwriting any prior snapshot)
  app.openapi(pushWorkQueueSnapshotRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const snapshot = await agentWorkQueueService.push(agentId, {
      computedAt: new Date(body.computedAt),
      items: body.items,
    });
    return c.json({ snapshot: serializeWorkQueueSnapshot(snapshot) }, 200);
  });

  // GET /agents/:id/work-queue — read the latest snapshot, 404 if none yet
  app.openapi(getWorkQueueSnapshotRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const snapshot = await agentWorkQueueService.get(agentId);
    if (!snapshot) {
      throw new NotFoundError(`no work-queue snapshot for agent ${agentId}`);
    }
    return c.json({ snapshot: serializeWorkQueueSnapshot(snapshot) }, 200);
  });

  return app;
}

// ─── Serializers ────────────────────────────────────────────────────────────────
//
// Prisma returns Date objects; the Zod response schemas expect ISO strings.

function serializePhaseMethodology(row: {
  updatedAt: Date;
  [k: string]: unknown;
}): z.infer<typeof AgentPhaseMethodologySchema> {
  return {
    ...row,
    updatedAt: row.updatedAt.toISOString(),
  } as z.infer<typeof AgentPhaseMethodologySchema>;
}

function serializeWorkQueueSnapshot(snapshot: {
  id: string;
  agentId: string;
  computedAt: Date;
  items: unknown;
  createdAt: Date;
}): z.infer<typeof AgentWorkQueueSnapshotSchema> {
  return {
    id: snapshot.id,
    agentId: snapshot.agentId,
    computedAt: snapshot.computedAt.toISOString(),
    items: snapshot.items as z.infer<
      typeof AgentWorkQueueSnapshotSchema
    >["items"],
    createdAt: snapshot.createdAt.toISOString(),
  };
}

// ─── OpenAPI contribution ───────────────────────────────────────────────────────

/**
 * The coding routes' fragment of admin/openapi.json, generated from the same
 * route definitions (no services needed). Each path and component is placed
 * where it sat before the split, so the composed document is byte-identical.
 */
export function codingAdminOpenApi(): AdminOpenApiContribution {
  const doc = createCodingAdminApiApp({
    agentService: { exists: async () => false, getSummary: async () => null },
    agentPhaseMethodologyService: {
      listAll: async () => [],
      upsert: async () => {
        throw new Error("spec generation only");
      },
      remove: async () => {
        throw new Error("spec generation only");
      },
    },
    agentWorkQueueService: {
      push: async () => {
        throw new Error("spec generation only");
      },
      get: async () => null,
    },
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    sessionSecret: "openapi-spec-generation-only",
  }).getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "coding (internal)", version: "0.1.0" },
  });
  return {
    paths: (doc.paths ?? {}) as Record<string, Record<string, unknown>>,
    schemas: (doc.components?.schemas ?? {}) as Record<string, unknown>,
    placeAfter: {
      paths: {
        "/agents/{id}/phase-methodology": "/agents/{id}/plugins",
        "/agents/{id}/phase-methodology/{phase}":
          "/agents/{id}/phase-methodology",
        "/agents/all/cron-runs/adherence": "/agents/{id}/cron-runs/outcomes",
        "/agents/all/cron-runs/adherence-summary":
          "/agents/all/cron-runs/adherence",
        "/agents/all/cron-runs/adherence-trend":
          "/agents/all/cron-runs/adherence-summary",
        "/agents/all/cron-runs/adherence-skipped":
          "/agents/all/cron-runs/adherence-trend",
        "/agents/all/cron-runs/adherence-runs":
          "/agents/all/cron-runs/adherence-skipped",
        "/agents/all/cron-runs/adherence-compare":
          "/agents/all/cron-runs/adherence-runs",
        "/agents/all/cron-runs/summary":
          "/agents/all/cron-runs/adherence-compare",
        "/agents/{id}/adherence": "/agents/all/cron-runs/summary",
        "/agents/{id}/work-queue": "/agents/{id}/chat-tokens/daily",
      },
      schemas: {
        PhaseMethodologyListWrapper: "PatchAgentPluginBody",
        AgentPhaseMethodology: "PhaseMethodologyListWrapper",
        PhaseMethodologyWrapper: "AgentPhaseMethodology",
        PutAgentPhaseMethodologyBody: "PhaseMethodologyWrapper",
        WorkQueueSnapshotWrapper: "ChatTokenModelEntry",
        AgentWorkQueueSnapshot: "WorkQueueSnapshotWrapper",
        RankedWorkItem: "AgentWorkQueueSnapshot",
        PushWorkQueueSnapshotBody: "RankedWorkItem",
        AdherenceSummary: "ChatTokenModelEntry",
        AdherenceCommandSummary: "AdherenceSummary",
        AdherenceSummaryStep: "AdherenceCommandSummary",
        AdherenceTrend: "AdherenceSummaryStep",
        AdherenceTrendCommand: "AdherenceTrend",
        AdherenceTrendBucket: "AdherenceTrendCommand",
        AdherenceSkipped: "AdherenceTrendBucket",
        AdherenceSkippedStepRow: "AdherenceSkipped",
        AdherenceItemRuns: "AdherenceSkippedStepRow",
        AdherenceItemRun: "AdherenceItemRuns",
        AdherenceItemRunStep: "AdherenceItemRun",
        AdherenceCompare: "AdherenceItemRunStep",
        AdherenceComparePeriod: "AdherenceCompare",
        AdherenceCompareStep: "AdherenceComparePeriod",
        AdherenceCompareStepPeriod: "AdherenceCompareStep",
        AdherenceCompareReasons: "AdherenceCompareStepPeriod",
        AdherenceCompareSplitRow: "AdherenceCompareReasons",
        RunsSummary: "AdherenceCompareSplitRow",
      },
    },
  };
}
