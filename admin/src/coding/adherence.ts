/**
 * admin/src/coding/adherence.ts
 * Command adherence report (originally the dev-task adherence report, DTA-1.2;
 * dev-task remains the default command). For each non-skipped dev-task run,
 * compares the run's AgentCronRunSkillUsage rows (subagents appear as
 * kind="agent", name=<subagent_type>) against the required-steps table
 * (plugins/shipwright/references/required-steps/dev-task.json, DTA-2.1) and
 * records per-step ran/skipped. Aggregates per-step adherence rates over a
 * time window, per contextFingerprint (byVariant; null when absent) and per
 * commandVariant (byCommandVariant: "default" | "alternate", DTA-1.3; null for
 * unattributed runs) — the key the DTA-2.3 A/B trial splits on.
 *
 * Task-bearing vs silent: a run is task-bearing when it was dispatched against
 * a work item (itemId set). Non-skipped runs with no itemId are silent /
 * no-ready-task ticks that never executed the command; they are listed
 * (taskBearing=false) and counted, but excluded from every series so rates
 * cover only runs that actually executed dev-task.
 *
 * Step detection check: a run whose skill usage contains an
 * agent/general-purpose row (the Step 5 implementation subagent) is reported
 * as Step 5 ran — covered by a unit fixture. A single dispatch does not also
 * satisfy 6.5 (see evaluateRun).
 *
 * Task-store join (DTA-6.2): steps 2, 6, 8, 9, 9b and 10 are proven by task-store
 * data rather than a dispatch — task.startedAt (2), task.simplifyTotal (6, the
 * lean dev-task PATCHes the Simplify counts at Step 10; DTA-8.3), verification-check rows
 * (8), task.pr/prCreatedAt (9), task.ciFixAttempts (9b, 0 counts as ran) and
 * task.ciGateResult (10, the hand-off; any stored value, "none" included). They are
 * measured only when the caller supplies a RunEnrichment for the run;
 * otherwise (no fetchers, task 404, fetch failure) they stay "unmeasured".
 * Any step whose stored proof is absent reads "unmeasured", never "skipped";
 * only a present record showing the step did not happen (e.g. checks that
 * all failed to run) reads "skipped".
 *
 * Per-arm outcomes (DTA-8.2): each series (overall, byVariant,
 * byCommandVariant) also carries `outcomes` — PRs, mean patch/review cycles,
 * share of tasks with 0 and 2+ patch cycles, CI first-pass rate and mean
 * ciFixAttempts — computed from the same per-itemId RunEnrichment the step
 * measurements use (no extra task-store lookups). A task counts once per
 * series (deduped by itemId) and only when ALL its task-bearing runs share
 * that series' key; tasks that ran under more than one commandVariant
 * (retries across arms, null counts as a value) are excluded from arm
 * outcomes and reported as counts.mixedTasks. Means are sum/count over those
 * single-arm tasks; ciFirstPassRate = count(ciFixAttempts == 0) /
 * count(ciFixAttempts != null). Arm membership is judged on the raw
 * (pre-merge) cron rows, so a task re-dispatched under another arm still
 * counts as mixed after mergeRunRows collapses it into one logical run.
 *
 * Stalled/resumed runs (DTA-8.3): a stalled run that is reclaimed gets a new
 * AgentCronRun row for the same itemId (and sessionId). Rows sharing an itemId
 * are merged into one logical run judged on the union of their skill usage
 * (see mergeRunRows); it is counted once, attributed to the latest row.
 * Step 6 caveat: simplifyTotal is task-level, so a null means "never recorded
 * by Step 10" (including runs that stalled before Step 10) and reads as
 * unmeasured.
 *
 * Patch scoring (DTA-9.2): `command: "patch"` scores the phase cron
 * shipwright-patch against patch.json by the path the run took (see
 * adherence-patch-path.ts). Review path: a stated 5a.6b or 5a.7 line, or a
 * patch-source resolved finding in the run window. CI path: a stated 6b.6
 * line, or a patch write in the window that changed the CI failure fields.
 * The dispatch steps (5b review, 6c CI) read ran when the run dispatched an
 * agent per path it took, skipped only when a single-path run pushed a commit
 * and dispatched none, and unmeasured otherwise (including a step outside the
 * run's known path). 4c.5 reads ran when a patch write falls in the window
 * and the run is not known to be review-only or CI-only, else unmeasured. An
 * item's merged row scores each run (session) on its own stated lines, writes
 * and dispatches, then combines the statuses: ran if any run ran the step,
 * else skipped if any run skipped it, else unmeasured. The claim steps (5a.6
 * review, 6b.5 CI) read ran on their path when a patch claim covers the run,
 * the upserts when a patch write falls in the window (5c.5 review, also from a
 * resolved finding; 6d.5 CI; on a run that took both paths, 6d.5 needs a write
 * that changed the CI failure fields and 5c.5 one that did not, or a resolved
 * finding), else unmeasured, never skipped. 3d (runs only on
 * no-op runs, which are not scored), 4a.6 and 4b (the merge-conflict path
 * leaves no mark) and 6.5 (verifying CI writes nothing) are not measurable. A
 * patch run's itemId is "org/repo#N" (or a task id, resolved via getTask) and
 * keys the PR's run facts (GET /adherence-facts).
 *
 * Cost and patch guardrails (DTA-9.3): each series carries `cost` — mean cost
 * per run and token totals, summed from the run's modelBreakdown rows (a
 * merged stalled/resumed run sums all its rows). Runs with no breakdown are
 * not counted in meanCostUsd. Arm series (byVariant, byCommandVariant) drop
 * runs of tasks that ran under more than one key, like outcomes; overall
 * keeps every run. For `command: "patch"` each series also carries
 * `patchGuardrails` over its single-arm PRs: repeatPatchRate
 * (patchCycles >= 2, i.e. patched again after a push), ciGreenAfterPatchRate
 * (patched PRs with consecutiveCiFailureCount == 0 — a proxy, the PR record
 * has no direct CI-green flag) and meanPatchCycles. Mixed PRs (run under both
 * arms) are excluded and reported as counts.mixedPrs.
 *
 * Effort (PAE-3.1): each series also carries `effort` — mean turns, mean
 * duration (completedAt - startedAt, ms) and mean first-turn context tokens
 * (baselineContextTokens), each as {n, missing, mean}. Runs lacking a value
 * (null turns, unfinished run, resumed run with no baseline) are excluded
 * from that mean and counted in `missing`. A merged stalled/resumed run sums
 * turns and duration and keeps the first row's baseline. Arm series use the
 * same single-arm filter as cost; overall keeps every run.
 *
 * Review guardrails (DTA-10.3): for `command: "review"` each series carries
 * `reviewGuardrails` over its single-arm PRs that have been reviewed at least
 * once (reviewCycles >= 1): repeatReviewRate (reviewCycles > 1),
 * cleanFirstPassApproveRate (reviewCycles == 1 and reviewState "approved" —
 * the PR record keeps no per-review history, so this is a proxy for "first
 * review at head was APPROVE") and meanReviewCycles. Mixed PRs are excluded
 * and reported as counts.mixedPrs. Confound: until DTA-11.1 ships, the
 * unaddressed-findings gate's false positive can force a re-review, inflating
 * repeatReviewRate without the review itself having been wrong.
 *
 * Account filter and bulk enrichment (metrics-quality-tab 4.4): report()
 * takes AdherenceReportOptions. `scope` keeps only runs whose
 * cron belongs to that account's agents and passes the account to every
 * task-store read. `bulk` reads the window's task-store facts once
 * (getAdherenceFacts: tasks and PRs updated since `from`, with their checks
 * and events, paged to the end) instead of per run, so requests do not grow
 * with the run count; step scoring is the same, and the per-run gate and
 * posted-review reads are skipped (no `gate`/`postedComments`). Per-item rows
 * (`itemRuns`) come from the same facts, without did-nothing runs; the
 * skipped-steps read is built that way. With no options the detailed report is
 * unchanged.
 *
 * Stated skip reasons come from the run's gate record first (task events for
 * dev-task, PR events for review) and, when it has no line for the step, from
 * the run's closing-message event (the only source for patch and merge). The
 * bulk path reads both from the events the facts read joins onto its rows
 * (closing events without message text), the per-run reads from the task or PR
 * event log. A skip with no reason is split into "gave none" (a gate record or
 * closing event matched the run) and "not recorded" (neither). A task store
 * that returns none of the events leaves those reasons absent.
 *
 * Unmeasured steps (report-mode-skip-reasons 9.4): on per-item rows (and so the
 * skipped-steps list) a line the run stated for the step is shown as
 * self-reported, ahead of any reason the scoring gives it. No other stored
 * reason attaches, and no status, rate or count changes.
 *
 * Reported steps (`[step-ran:<id>]`) come from the same events in the same
 * order, in the per-run and the bulk reads alike.
 *
 * Lost run records: a run's skill usage is written only when it completes,
 * so a row with completedAt null and no skill usage (a run cut off by an agent
 * restart, or one still running) lost everything it dispatched. Absent proof
 * reads unmeasured, never skipped, so this is applied at read time (no
 * backfill): for dev-task, when any row of a merged task has a lost record, a
 * dispatch-proven step with no dispatch in the surviving rows reads
 * unmeasured (a step dispatched in a surviving row still reads ran). For
 * review and patch each pass stands alone: lost rows are ignored, and an item
 * with only lost rows reads unmeasured. A run held back only by that is
 * notJudged: neither adherent nor non-adherent, left out of the run counts and
 * rates and reported as counts.notJudgedRuns; another mandatory step really
 * skipped keeps it non-adherent. Per-item rows show such steps unmeasured with
 * reason "run did not finish; no record"; for dev-task a later run of the same
 * task reads them unmeasured too.
 *
 * Cut-off runs: a row with completedAt null that does have skill usage (a
 * partial record). Its recorded dispatches count as ran. While the latest row
 * of a merged run, lost rows aside, is such a row, the run is scored like a
 * lost record, for every command; once a later run completes, missing steps
 * are judged as usual on all the rows. Per-item rows follow the same rules.
 * For dev-task a run after one that never completed (lost or cut off)
 * reads its missing dispatch-proven steps unmeasured.
 *
 * Review dispatch (adherence-reasons 3.5): step 7 is judged against the
 * reviewer list in force when the review ran, not the list configured now.
 * Each recorded pass is matched (matchGateEvent) to the gate event recorded
 * on the PR record when it ended. With a recorded pass or miss on any pass,
 * the types recorded missing and not dispatched in any recorded pass of the
 * merged item are the misses (none = ran). With none recorded: every current
 * type dispatched = ran, no reviewer dispatched = skipped, otherwise
 * unmeasured (the list at the time is not known) and the run is notJudged.
 * The bulk path reads the window's gate events once, with the other facts
 * (facts.gateEvents, from GET /adherence-facts); a store with none leaves the
 * no-record rule.
 *
 * Review record (report-mode-skip-reasons 8.2): step 11b reads ran when a
 * `complete` write on the PR record falls in the run window of one of the
 * run's passes, else unmeasured (staged and already-reviewed runs do not call
 * complete), never skipped. The record's current reviewState is not read: a
 * later patch resets it. A write that also falls in the window of another run
 * of the item counts for neither. Step 10.4 reads ran when a pass of the PR has
 * a stored scan status and no pass has `not_recorded` (blank passes are
 * ignored), else unmeasured with the reason "no scan status stored". The bulk
 * path reads both from the facts read.
 *
 * IMPORTANT: a dispatch proves a step *started*, not that it was done well.
 * Step 7 is proven by the run's own `[step-ran:7]` line; a step with no proof
 * of its kind (no dispatch, stored value or stated line) is reported as
 * "unmeasured" and excluded from adherence rates.
 */

import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import requiredStepsFile from "../../../plugins/shipwright/references/required-steps/dev-task.json" with {
  type: "json",
};
import mergeStepsFile from "../../../plugins/shipwright/references/required-steps/merge.json" with {
  type: "json",
};
import patchStepsFile from "../../../plugins/shipwright/references/required-steps/patch.json" with {
  type: "json",
};
import reviewStepsFile from "../../../plugins/shipwright/references/required-steps/review.json" with {
  type: "json",
};
import {
  type AbArmSample,
  type AbVerdictReport,
  computeAbVerdict,
} from "./ab-verdict.ts";
import { type AccountScope, scopeAccountId } from "./account-scope.ts";
import {
  combinePatchStatuses,
  derivePatchPath,
  type PatchRun,
  type PatchStepStatus,
  patchClaimStatus,
  patchDispatchStatus,
  patchPathUpsertStatus,
  patchRunWindows,
  patchUpsertStatus,
} from "./adherence-patch-path.ts";
import {
  didNothingReason,
  exemptRunReason,
  parseStatedReasons,
  parseStepsRan,
  REASON_LOST_RECORD,
  REASON_NO_SCAN_STATUS,
  REASON_NO_REASON_GIVEN,
  REASON_NOT_RECORDED,
  REASON_REVIEWER_LIST_UNKNOWN,
  type ReasonEntry,
  type ReasonSource,
  STEP_ID_ALIASES,
  type StatedReason,
  type StepRan,
  type StepReasonInput,
  type StoredCheck,
  type StoredReasonContext,
  skippedStepReason,
  statedIdMatchesStep,
  statedStepReason,
} from "./adherence-reasons.ts";
import {
  type SkippedStepRow,
  skippedStepRows,
} from "./adherence-skipped-rows.ts";
import {
  type PostedCommentFlag,
  type PostedCommentScore,
  type ReviewPassRecord,
  scorePostedComment,
  selectReviewPass,
} from "./review-posted-comment.ts";
import type { AdherenceFactPrRunFacts } from "./task-store-fetchers.ts";

export type ProofKind =
  | "dispatch"
  | "apiCall"
  | "taskStoreState"
  | "selfReported"
  | "unmeasured";

export interface RequiredStep {
  stepNumber: string;
  title: string;
  mandatory: boolean;
  proofOfRunning: string;
  measurable: boolean;
  /**
   * How the step is proven (adherence-platform 2.1): "dispatch" = agent
   * dispatch row in skill usage; "apiCall" = a task-store/API call the step
   * makes; "taskStoreState" = task-store data/enrichment; "selfReported" =
   * a `[step-ran:<id>] <result>` line the run stated (read as followed, never
   * skipped; absent reads unmeasured); "unmeasured" = no durable proof
   * (measurable: false).
   */
  proofKind: ProofKind;
  /** Patch only: any | review | conflict | ci. */
  lane?: string;
}

export interface SkillUsageRow {
  kind: string;
  name: string;
  invocations: number;
  /** Model the dispatch ran on (run telemetry); null/absent when unrecorded. */
  model?: string | null;
}

/** One per-criterion spec-compliance outcome recorded at dev-task hand-off. */
export interface SpecComplianceEntry {
  criterion: string;
  result: "met" | "partial" | "not_met";
}

/** Task-store data joined onto a run (DTA-6.2). */
export interface RunEnrichment {
  task: {
    repo?: string | null;
    startedAt: string | null;
    pr: number | null;
    prCreatedAt: string | null;
    /** Task-store CI fix attempts (DTA-8.2); null/absent when unrecorded. */
    ciFixAttempts?: number | null;
    /** Simplify fix count PATCHed at Step 10; null/absent when never recorded. */
    simplifyTotal?: number | null;
    /** Stored block / skip reasons (read-only, for per-item reason entries). */
    blockedReason?: string | null;
    blockedReasonCode?: string | null;
    lastSkipReason?: string | null;
    /** dev-task hand-off values (read-only, for per-item run rows). */
    docsSkipReason?: string | null;
    specComplianceResult?: SpecComplianceEntry[] | null;
    ciGateResult?: string | null;
  };
  checks: StoredCheck[];
  /** PR record outcome; null when the task has no PR / it wasn't found. */
  pr: {
    /** PR record id; keys GET /prs/:id/events for gate outcomes. */
    id?: string | null;
    commitsCiFix: number | null;
    /** Per-arm outcomes (DTA-8.2) and patch scoring (DTA-9.2). */
    patchCycles?: number | null;
    reviewCycles?: number | null;
    /** Patch scoring (DTA-9.2). */
    commitSha?: string | null;
    /** Patch guardrails (DTA-9.3); 0 = no CI failure reported to patch. */
    consecutiveCiFailureCount?: number | null;
    /** Review scoring (DTA-10.2): set when review posts and marks the record. */
    reviewState?: string | null;
    reviewedCommitSha?: string | null;
    agentId?: string | null;
  } | null;
}

/**
 * Commands the command-adherence report can score; dev-task is the default.
 *
 * Disambiguation: "command adherence" (this system) and the `command` LoopPhase
 * value (dev-command, which executes command-kind tasks) are unrelated despite
 * the shared word.
 */
export type AdherenceCommand = "dev-task" | "patch" | "review" | "merge";
export const ADHERENCE_COMMANDS: readonly AdherenceCommand[] = [
  "dev-task",
  "patch",
  "review",
  "merge",
];

/**
 * Task-store facts for a whole window, read in bulk (see
 * AdherenceFetchers.getAdherenceFacts). Rows not keyed by an itemId of the
 * window are ignored.
 */
export interface AdherenceFactsInput {
  tasks: (RunEnrichment["task"] & { id: string; repo?: string | null })[];
  prs: (NonNullable<RunEnrichment["pr"]> & {
    repo: string;
    prNumber: number;
  })[];
  checks: (StoredCheck & { taskId: string | null })[];
  /**
   * Gate events of PR records (GET /adherence-facts), keyed by repo and number.
   * Absent or empty when the task store has none.
   */
  gateEvents?: (GateEventRow & { repo: string; prNumber: number })[];
  /** Gate events of tasks, keyed by task id. */
  taskGateEvents?: (GateEventRow & { taskId: string })[];
  /** Closing-message events of tasks, keyed by task id. */
  taskClosingEvents?: (ClosingEventFact & { taskId: string })[];
  /** Closing-message events of PR records, keyed by repo and number. */
  prClosingEvents?: (ClosingEventFact & { repo: string; prNumber: number })[];
  /**
   * Run facts of PR records, keyed by repo and number. Absent (no entry, or no
   * field on it) is unmeasured, never the same as an empty list.
   */
  prRunFacts?: (AdherenceFactPrRunFacts & {
    repo: string;
    prNumber: number;
  })[];
}

/** A closing-message event of the bulk read; it never carries the text. */
interface ClosingEventFact {
  runId: string;
  statedReasons: StatedReason[];
  stepsRan: StepRan[];
}

/**
 * Subset of the task-store fetchers the report uses; all optional. The
 * per-run reads take a required `AccountScope`; a single-account scope makes the
 * task store answer for that account only.
 */
export interface AdherenceFetchers {
  getTask?: (
    itemId: string,
    scope: AccountScope,
  ) => Promise<(RunEnrichment["task"] & { repo?: string | null }) | null>;
  getPrByNumber?: (
    repo: string,
    pr: number,
    scope: AccountScope,
  ) => Promise<RunEnrichment["pr"]>;
  getVerificationChecks?: (
    itemId: string,
    scope: AccountScope,
  ) => Promise<{ status: string }[]>;
  /** Task audit events, oldest first (GET /tasks/:id/events); gate outcomes. */
  getTaskEvents?: (
    taskId: string,
    scope: AccountScope,
  ) => Promise<GateEventRow[]>;
  /** PR record by id (GET /prs/:id); null when absent or out of scope. */
  getPrById?: (
    prId: string,
    scope: AccountScope,
  ) => Promise<{ repo: string; prNumber: number } | null>;
  /** PR audit events, oldest first (GET /prs/:id/events); gate outcomes. */
  getPrEvents?: (prId: string, scope: AccountScope) => Promise<GateEventRow[]>;
  /**
   * Bulk mode: every task-store fact the step scoring needs for a window, in
   * a bounded number of requests that does not grow with the run count.
   */
  getAdherenceFacts?: (
    window: { since?: string; prRefs?: string[] },
    scope: AccountScope,
  ) => Promise<AdherenceFactsInput>;
  /** The agent's phaseMethodology.review value; null/absent = default reviewer. */
  getReviewSubagentType?: (agentId: string) => Promise<string | null>;
  /**
   * Recorded review passes of a PR record (`GET /prs/:id/review-passes`),
   * oldest first. The posted-comment check reads only this.
   */
  getReviewPasses?: (
    prId: string,
    scope: AccountScope,
  ) => Promise<ReviewPassRecord[]>;
}

/** The slice of a task/PR audit event the gate section reads. */
export interface GateEventRow {
  field: string;
  method?: string | null;
  newValue: string | null;
  /** When the event was recorded (ISO); used for the pre-runId fallback. */
  at?: string | null;
}

const CLOSING_MESSAGE_FIELD = "closingMessage";
const CLOSING_MESSAGE_METHOD = "recordClosingMessage";

/** A closing-message event matched to a run. */
interface ClosingMatch {
  /** Null for an event of the bulk read, which carries no message text. */
  message: string | null;
  statedReasons: StatedReason[];
  stepsRan: StepRan[];
}

/**
 * Closing message of a run: the latest closing-message event whose runId is
 * one of the run's ids. Malformed payloads never match.
 */
export function matchClosingMessage(
  events: GateEventRow[] | undefined,
  ids: string[],
): string | null {
  return matchClosingEvent(events, ids)?.message ?? null;
}

/**
 * Latest closing-message event of a run: its message and the stated reasons
 * it carries (the only record of them for patch and merge, which have no gate
 * record). Events of the bulk read carry no message; they match with a null one
 * and never replace an event that has a message.
 */
export function matchClosingEvent(
  events: GateEventRow[] | undefined,
  ids: string[],
): ClosingMatch | null {
  let found: ClosingMatch | null = null;
  for (const e of events ?? []) {
    if (
      e.field !== CLOSING_MESSAGE_FIELD ||
      e.method !== CLOSING_MESSAGE_METHOD ||
      !e.newValue
    ) {
      continue;
    }
    try {
      const v = JSON.parse(e.newValue) as {
        runId?: unknown;
        message?: unknown;
        statedReasons?: unknown;
        stepsRan?: unknown;
      };
      if (typeof v.runId !== "string" || !ids.includes(v.runId)) continue;
      const message =
        typeof v.message === "string" && v.message !== "" ? v.message : null;
      // A message that is there but empty or not text is malformed.
      if (message === null && (v.message !== undefined || found?.message)) {
        continue;
      }
      found = {
        message,
        statedReasons: parseStatedReasons(v.statedReasons),
        stepsRan: parseStepsRan(v.stepsRan),
      };
    } catch {}
  }
  return found;
}

/** Recorded gate outcome, or `unrecorded` when no (valid) event exists. */
export type GateOutcomeValue = "pass" | "miss" | "exempt" | "unrecorded";

export interface GateCounts {
  pass: number;
  miss: number;
  exempt: number;
  unrecorded: number;
}

export interface GateRunInput {
  agentId: string | null;
  phase: string;
  outcome: GateOutcomeValue;
  /** finding-verifier ran (reported separately; never alters pass/miss). */
  verifierRan: boolean;
  /** Reviewer agent dispatches in the run. */
  reviewerDispatches: number;
}

interface GateGroup {
  counts: GateCounts;
  /** miss / (pass + miss); null with no denominator. Exempt/unrecorded excluded. */
  missRate: number | null;
}

interface GateReport extends GateGroup {
  byPhase: (GateGroup & { phase: string })[];
  byAgent: (GateGroup & { agentId: string | null })[];
  /** Verifier / multi-reviewer reporting; independent of pass and miss. */
  verifier: { ran: number; notRan: number; multiReviewerRuns: number };
}

const GATE_FIELD = "gate";
const GATE_METHOD = "recordGate";
const FINDING_VERIFIER = "shipwright:finding-verifier";
const GATE_OUTCOME_VALUES = new Set(["pass", "miss", "exempt"]);

/**
 * Latest recorded gate outcome from a task/PR event list (oldest first).
 * Absent, malformed or unknown payloads are `unrecorded`, never pass.
 */
export function latestGateOutcome(events?: GateEventRow[]): {
  outcome: GateOutcomeValue;
  phase?: string;
} {
  const last = [...(events ?? [])]
    .reverse()
    .find((e) => e.field === GATE_FIELD && e.method === GATE_METHOD);
  if (!last?.newValue) return { outcome: "unrecorded" };
  try {
    const v = JSON.parse(last.newValue) as {
      outcome?: unknown;
      phase?: unknown;
    };
    if (typeof v.outcome !== "string" || !GATE_OUTCOME_VALUES.has(v.outcome)) {
      return { outcome: "unrecorded" };
    }
    return {
      outcome: v.outcome as GateOutcomeValue,
      ...(typeof v.phase === "string" ? { phase: v.phase } : {}),
    };
  } catch {
    return { outcome: "unrecorded" };
  }
}

/** True when the finding-verifier agent was dispatched at least once. */
/** A gate event matched to a run. */
export interface GateMatch {
  outcome: GateOutcomeValue;
  reason?: string;
  /** Required dispatch types the gate recorded as missing. */
  missing?: string[];
  /** Self-reported reasons the run stated for missed steps (never scored). */
  statedReasons?: StatedReason[];
  /** Steps the run stated it did (self-reported; never scored as skipped). */
  stepsRan?: StepRan[];
  by: "runId" | "time";
}

/** Slack after a run's completion within which a runId-less gate still matches. */
const GATE_TIME_GRACE_MS = 10 * 60_000;

/**
 * Gate record of one run. Events carrying a runId match on it alone (the
 * latest wins). Older events without a runId match by time: recorded between
 * the run's start and its completion plus a grace window. Malformed payloads
 * never match.
 */
export function matchGateEvent(
  events: GateEventRow[] | undefined,
  run: { ids: string[]; startedAt: Date | null; completedAt: Date | null },
): GateMatch | null {
  let byId: GateMatch | null = null;
  let byTime: GateMatch | null = null;
  for (const e of events ?? []) {
    if (e.field !== GATE_FIELD || e.method !== GATE_METHOD || !e.newValue) {
      continue;
    }
    let v: {
      outcome?: unknown;
      reason?: unknown;
      runId?: unknown;
      missing?: unknown;
      statedReasons?: unknown;
      stepsRan?: unknown;
    };
    try {
      v = JSON.parse(e.newValue);
    } catch {
      continue;
    }
    if (typeof v.outcome !== "string" || !GATE_OUTCOME_VALUES.has(v.outcome)) {
      continue;
    }
    const statedReasons = parseStatedReasons(v.statedReasons);
    const stepsRan = parseStepsRan(v.stepsRan);
    const match: GateMatch = {
      outcome: v.outcome as GateOutcomeValue,
      ...(typeof v.reason === "string" ? { reason: v.reason } : {}),
      ...(Array.isArray(v.missing)
        ? {
            missing: v.missing.filter(
              (m): m is string => typeof m === "string",
            ),
          }
        : {}),
      ...(statedReasons.length > 0 ? { statedReasons } : {}),
      ...(stepsRan.length > 0 ? { stepsRan } : {}),
      by: "runId",
    };
    if (typeof v.runId === "string") {
      if (run.ids.includes(v.runId)) byId = match;
      continue;
    }
    const at = e.at ? new Date(e.at).getTime() : Number.NaN;
    if (!run.startedAt || Number.isNaN(at) || at < run.startedAt.getTime()) {
      continue;
    }
    const end = run.completedAt
      ? run.completedAt.getTime() + GATE_TIME_GRACE_MS
      : Number.POSITIVE_INFINITY;
    if (at <= end) byTime = { ...match, by: "time" };
  }
  return byId ?? byTime;
}

export function findingVerifierRan(usage: SkillUsageRow[]): boolean {
  return usage.some(
    (r) =>
      r.kind === "agent" && r.name === FINDING_VERIFIER && r.invocations > 0,
  );
}

/** Reviewer agent dispatches (code-reviewer / reviewer*), verifier excluded. */
export function reviewerDispatchCount(usage: SkillUsageRow[]): number {
  return usage
    .filter(
      (r) =>
        r.kind === "agent" &&
        r.name !== FINDING_VERIFIER &&
        /reviewer/i.test(r.name),
    )
    .reduce((n, r) => n + r.invocations, 0);
}

const emptyGateCounts = (): GateCounts => ({
  pass: 0,
  miss: 0,
  exempt: 0,
  unrecorded: 0,
});

function gateGroup(runs: GateRunInput[]): GateGroup {
  const counts = emptyGateCounts();
  for (const r of runs) counts[r.outcome]++;
  const denom = counts.pass + counts.miss;
  return { counts, missRate: denom === 0 ? null : counts.miss / denom };
}

/**
 * Pure aggregation of recorded gate outcomes. It decides nothing about which
 * dispatches are required (that lives in the gate and required-steps JSON).
 */
export function aggregateGate(runs: GateRunInput[]): GateReport {
  const byPhase = new Map<string, GateRunInput[]>();
  const byAgent = new Map<string | null, GateRunInput[]>();
  for (const r of runs) {
    byPhase.set(r.phase, [...(byPhase.get(r.phase) ?? []), r]);
    byAgent.set(r.agentId, [...(byAgent.get(r.agentId) ?? []), r]);
  }
  const ran = runs.filter((r) => r.verifierRan).length;
  return {
    ...gateGroup(runs),
    byPhase: [...byPhase]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([phase, rs]) => ({ phase, ...gateGroup(rs) })),
    byAgent: [...byAgent]
      .sort(([a], [b]) => (a ?? "\uffff").localeCompare(b ?? "\uffff"))
      .map(([agentId, rs]) => ({ agentId, ...gateGroup(rs) })),
    verifier: {
      ran,
      notRan: runs.length - ran,
      multiReviewerRuns: runs.filter((r) => r.reviewerDispatches > 1).length,
    },
  };
}

type StepStatus = "ran" | "skipped" | "unmeasured";

interface RunStepResult {
  stepNumber: string;
  status: StepStatus;
  /**
   * Skipped steps only: where the stored reason came from. Absent = no reason
   * given or not recorded (set by the service, which holds the stored facts).
   */
  reasonSource?: ReasonSource;
  /**
   * Skipped steps with no `reasonSource` only: the run has a gate record or a
   * closing-message event, so it gave no reason (absent = nothing recorded).
   */
  noReasonGiven?: true;
  /**
   * Skipped steps, bulk reads only: the stored reason text ("no reason given" /
   * "not recorded" when none), read by the period comparison. Unmeasured
   * review 10.4, every read: why it is unmeasured.
   */
  reason?: string;
}

/** Skipped-step counts split by whether a reason is stored for the skip. */
interface SkippedReasonCounts {
  /** Skipped steps with a stored reason; with + without = `skipped`. */
  skippedWithReason: number;
  /** Skipped steps with no reason given / not recorded. */
  skippedNoReason: number;
  /**
   * `skippedNoReason` runs with a gate record or closing-message event that
   * has no line for the step.
   */
  skippedNoReasonGiven: number;
  /**
   * `skippedNoReason` runs with neither; with `skippedNoReasonGiven` =
   * `skippedNoReason`.
   */
  skippedNotRecorded: number;
  /** `skippedWithReason` by where the reason came from. */
  skippedWithReasonBySource: Partial<Record<ReasonSource, number>>;
}

/** Count one step's skipped results over `runs`, split by reason. */
function countSkippedReasons(
  runs: RunAdherence[],
  stepNumber: string,
): SkippedReasonCounts {
  const bySource: Partial<Record<ReasonSource, number>> = {};
  let withReason = 0;
  let noReason = 0;
  let noReasonGiven = 0;
  for (const run of runs) {
    const s = run.steps.find((x) => x.stepNumber === stepNumber);
    if (s?.status !== "skipped") continue;
    if (s.reasonSource) {
      withReason++;
      bySource[s.reasonSource] = (bySource[s.reasonSource] ?? 0) + 1;
    } else {
      noReason++;
      if (s.noReasonGiven) noReasonGiven++;
    }
  }
  return {
    skippedWithReason: withReason,
    skippedNoReason: noReason,
    skippedNoReasonGiven: noReasonGiven,
    skippedNotRecorded: noReason - noReasonGiven,
    skippedWithReasonBySource: bySource,
  };
}

interface RunAdherence {
  runId: string;
  itemId: string | null;
  contextFingerprint: string | null;
  commandVariant: string | null;
  /** True when dispatched against a work item; false for silent ticks. */
  taskBearing: boolean;
  /** Summed modelBreakdown (DTA-9.3); null when the run has none. */
  usage: ModelBreakdownRow | null;
  /** Assistant turns (summed over merged rows); null when never recorded. */
  turns: number | null;
  /** completedAt - startedAt in ms (summed over merged rows); null when unknown. */
  durationMs: number | null;
  /** First-turn context tokens; null for resumed runs / older agent builds. */
  contextTokens: number | null;
  steps: RunStepResult[];
  /** True when every mandatory, dispatch-measurable step ran. */
  adherent: boolean;
  /** True when the run's record was lost or it was cut off (runLostRecord). */
  lostRecord?: true;
  /**
   * True when a mandatory dispatch-proven step is unmeasured only because the
   * record was lost or cut off and nothing else was skipped: the run is neither
   * adherent nor non-adherent and is left out of the run counts and rates.
   */
  notJudged?: true;
  missingSteps: string[];
  /** Review only: configured reviewer types that never dispatched (Step 7 miss). */
  missingReviewerTypes?: string[];
  /** Cron run's agent; null when unknown. */
  agentId?: string | null;
  /** Bulk reads only: when the run started (ISO); null when unknown. */
  startedAt?: string | null;
  /** Bulk reads only: the run's repo (task or PR ref); null when unknown. */
  repo?: string | null;
  /** Bulk reads only: the plugin version the run used; null when unrecorded. */
  pluginVersion?: string | null;
  /** Gate outcome (dev-task / review only); set by the service. */
  gate?: GateOutcomeValue;
  gatePhase?: string;
  verifierRan?: boolean;
  reviewerDispatches?: number;
  /** Review only: posted-comment / reviewer scoring (adherence-platform 3.4). */
  postedComment?: PostedCommentScore;
}

/** One row of the review report's posted-comment table. */
export interface PostedCommentRow extends PostedCommentScore {
  runId: string;
  itemId: string | null;
  agentId: string | null;
}

/** Counts over the posted-comment table (posted runs only, per check). */
interface PostedCommentSummary {
  runs: number;
  posted: number;
  adherent: number;
  flagged: { verdict: number; reviewers: number; commentId: number };
}

interface StepAdherenceRate extends SkippedReasonCounts {
  stepNumber: string;
  title: string;
  mandatory: boolean;
  measured: boolean;
  ran: number;
  skipped: number;
  /** ran / (ran + skipped); null when the step is unmeasured or has no runs. */
  rate: number | null;
}

/** Per-arm task outcomes (DTA-8.2); null means = no data. */
interface OutcomeMetrics {
  /** Distinct single-arm enriched tasks counted in this series. */
  tasks: number;
  /** Of those, tasks with a PR record (denominator for PR metrics). */
  prs: number;
  meanPatchCycles: number | null;
  shareZeroPatchCycles: number | null;
  shareTwoPlusPatchCycles: number | null;
  meanReviewCycles: number | null;
  /** count(ciFixAttempts == 0) / count(ciFixAttempts != null). */
  ciFirstPassRate: number | null;
  meanCiFixAttempts: number | null;
}

/** Token/cost usage of one run, summed over its modelBreakdown rows. */
export interface ModelBreakdownRow {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

interface CostMetrics {
  /** Runs counted (those with a modelBreakdown). */
  runsWithCost: number;
  totalCostUsd: number;
  /** totalCostUsd / runsWithCost; null when no run has a breakdown. */
  meanCostUsd: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/** Mean of one per-run value; runs lacking it are excluded and counted. */
interface MeanMetric {
  /** Runs that contributed a value. */
  n: number;
  /** Runs excluded because they lack the value. */
  missing: number;
  /** null when no run has the value. */
  mean: number | null;
}

/** Per-arm effort metrics: turns, wall-clock duration, first-turn context. */
interface EffortMetrics {
  turns: MeanMetric;
  durationMs: MeanMetric;
  contextTokens: MeanMetric;
}

/** Patch guardrails (DTA-9.3) over single-arm PRs with a PR record. */
interface PatchGuardrails {
  prs: number;
  /** count(patchCycles >= 2) / prs: patched again after a push. */
  repeatPatchRate: number | null;
  /** Of patched PRs (patchCycles > 0) with the field known, share with no CI failure. */
  ciGreenAfterPatchRate: number | null;
  meanPatchCycles: number | null;
}

/** Review guardrails (DTA-10.3) over single-arm, reviewed PRs. */
interface ReviewGuardrails {
  /** PRs with reviewCycles >= 1. */
  prs: number;
  /** count(reviewCycles > 1) / prs. May be confounded by DTA-11.1. */
  repeatReviewRate: number | null;
  /** count(reviewCycles == 1 && reviewState == "approved") / prs. */
  cleanFirstPassApproveRate: number | null;
  meanReviewCycles: number | null;
}

interface AdherenceSeries {
  /** Variant tag (contextFingerprint); null for runs without one. */
  variant: string | null;
  runs: number;
  adherentRuns: number;
  /** adherentRuns / runs; null when there are no runs. */
  adherenceRate: number | null;
  steps: StepAdherenceRate[];
  outcomes: OutcomeMetrics;
  cost: CostMetrics;
  /** Mean turns, duration and first-turn context per run. */
  effort: EffortMetrics;
  /** Patch command only. */
  patchGuardrails?: PatchGuardrails;
  /** Review command only. */
  reviewGuardrails?: ReviewGuardrails;
}

interface CommandVariantSeries extends Omit<AdherenceSeries, "variant"> {
  /** "default" | "alternate"; null for runs without attribution. */
  commandVariant: string | null;
}

interface RunCounts {
  /** All non-skipped dev-task runs in the window. */
  totalRuns: number;
  /** Runs dispatched against a work item; the denominator for all rates. */
  taskBearingRuns: number;
  /** Non-skipped runs with no work item (empty-queue ticks). */
  silentTicks: number;
  /**
   * Tasks whose task-bearing runs used more than one commandVariant (null
   * counts as a value). Excluded from per-arm outcomes.
   */
  mixedTasks: number;
  /** Patch and review commands: mixedTasks, where the item is a PR. */
  mixedPrs?: number;
  /** Task-bearing runs not judged: a run's record was lost or cut off. */
  notJudgedRuns: number;
}

/** One required step on a per-item run row. */
export interface ItemRunStep {
  stepNumber: string;
  title: string;
  status: StepStatus;
  /**
   * Set to "selfReported" on a step whose proof is the run's own
   * `[step-ran:<id>]` statement, so readers can tell it from recorded proof.
   */
  proofKind?: "selfReported";
  /**
   * Skipped steps only: the stored reason, "no reason given" or
   * "not recorded".
   */
  reason?: string;
  /** Where the stored reason came from; absent when there is none. */
  reasonSource?: ReasonSource;
}

/**
 * One run on the requested item (detailed route `itemId`). `counted` and
 * `exempt` runs are the scored runs the adherence rates are computed over
 * (`exempt` = its gate record is exempt; it keeps its steps and counts in the
 * rates as before). "did nothing" (skipped) runs come from a separate
 * uncounted read and never move a rate.
 */
export interface ItemRunRow {
  runId: string;
  command: AdherenceCommand;
  startedAt: string | null;
  /** PR the run worked on, when known. */
  pr: { repo: string | null; number: number } | null;
  state: "counted" | "did nothing" | "exempt";
  steps: ItemRunStep[];
  /** did-nothing / exempt runs: the stored reason, or "not recorded". */
  reason?: string;
  /** Where the stored reason came from; absent for "not recorded". */
  reasonSource?: ReasonSource;
  /** How the gate record was matched to the run, when one was. */
  gateMatch?: "runId" | "time";
  /** Counted/exempt runs: the run's closing message, or "not recorded". */
  closingMessage?: string;
  /** dev-task counted/exempt runs: hand-off values, or "not recorded". */
  docsSkipReason?: string;
  specComplianceResult?: SpecComplianceEntry[] | string;
  ciGateResult?: string;
}

export { REASON_NOT_RECORDED };

/** Gate-missing dispatch types that belong to one step, by command. */
function dispatchTypesForStep(
  command: AdherenceCommand,
  stepNumber: string,
): ((missing: string[]) => string[]) | undefined {
  if (command === "review") {
    return stepNumber === REVIEW_DISPATCH_STEP ? (m) => m : undefined;
  }
  if (command !== "dev-task") return undefined;
  const aux = new Set([SPEC_COMPLIANCE_REVIEWER, DOCS_REFRESHER]);
  switch (stepNumber) {
    case "5":
      return (m) => m.filter((t) => !aux.has(t));
    case "6.5":
      return (m) => m.filter((t) => t === SPEC_COMPLIANCE_REVIEWER);
    case "8.5":
      return (m) => m.filter((t) => t === DOCS_REFRESHER);
    default:
      return undefined;
  }
}

const reasonFields = (e: ReasonEntry) => ({
  reason: e.reason,
  ...(e.source ? { reasonSource: e.source } : {}),
});

interface AdherenceReport {
  /** Set only when the request named an item: that item's runs, oldest first. */
  itemRuns?: ItemRunRow[];
  disclaimer: string;
  counts: RunCounts;
  runs: RunAdherence[];
  overall: AdherenceSeries;
  byVariant: AdherenceSeries[];
  byCommandVariant: CommandVariantSeries[];
  /**
   * Default-vs-alternate verdict (minimum sample + MDE) over single-arm tasks;
   * see ab-verdict.ts for the method and constants.
   */
  abVerdict: AbVerdictReport;
  /** Set only for non-default commands (patch); absent for dev-task. */
  command?: AdherenceCommand;
  /** Gate outcomes (dev-task and review only); see aggregateGate. */
  gate?: GateReport;
  /** Review only: per-run posted-comment/dispatch adherence table. */
  postedComments?: { rows: PostedCommentRow[]; summary: PostedCommentSummary };
  /**
   * Bulk mode only: true when the window's task-store facts read hit its page
   * cap, so some runs are scored unenriched rather than measured. Absent
   * otherwise (including every non-bulk report).
   */
  truncated?: true;
}

export const ADHERENCE_DISCLAIMER =
  "A dispatch proves a step started, not that it was done well. Steps proven by neither a dispatch nor task-store data are unmeasured and excluded from rates.";

export const REQUIRED_STEPS: RequiredStep[] =
  requiredStepsFile.steps as RequiredStep[];
export const PATCH_REQUIRED_STEPS: RequiredStep[] =
  patchStepsFile.steps as RequiredStep[];
export const REVIEW_REQUIRED_STEPS: RequiredStep[] =
  reviewStepsFile.steps as RequiredStep[];
export const MERGE_REQUIRED_STEPS: RequiredStep[] =
  mergeStepsFile.steps as RequiredStep[];

/**
 * Commands with no gate record whose stated proof rides on the closing-message
 * event of the PR record (patch, merge).
 */
function usesClosingEvents(command: AdherenceCommand): boolean {
  return command === "patch" || command === "merge";
}

/** Required-steps table per non-default command. */
const COMMAND_STEPS: Partial<Record<AdherenceCommand, RequiredStep[]>> = {
  patch: PATCH_REQUIRED_STEPS,
  review: REVIEW_REQUIRED_STEPS,
  merge: MERGE_REQUIRED_STEPS,
};

/** Phase cron name per command (see agent/src/coding/loop-cron-classifier.ts). */
const PHASE_CRON_NAME: Record<AdherenceCommand, string> = {
  "dev-task": "shipwright-dev-task",
  patch: "shipwright-patch",
  review: "shipwright-review",
  merge: "shipwright-merge",
};

/** Patch dispatch steps, by the path that runs them. */
const PATCH_DISPATCH_LANES: Record<string, "review" | "ci"> = {
  "5b": "review",
  "6c": "ci",
};
/** Patch steps proven by a write on the PR record, on one path. */
const PATCH_PROOF_STEPS: Record<
  string,
  {
    lane: "review" | "ci";
    status: typeof patchClaimStatus;
  }
> = {
  "5a.6": { lane: "review", status: patchClaimStatus },
  "5c.5": { lane: "review", status: patchPathUpsertStatus },
  "6b.5": { lane: "ci", status: patchClaimStatus },
  "6d.5": { lane: "ci", status: patchPathUpsertStatus },
};
const PATCH_UPSERT_STEP = "4c.5";
const PATCH_MEASURED_STEPS = new Set([
  ...Object.keys(PATCH_DISPATCH_LANES),
  ...Object.keys(PATCH_PROOF_STEPS),
  PATCH_UPSERT_STEP,
]);

const REVIEW_DISPATCH_STEP = "7";
const REVIEW_RECORD_STEP = "11b";
/** PR event method of POST /prs/:id/complete, step 11b's write. */
const PR_COMPLETE_METHOD = "complete";
/** Review step proven by the stored scan statuses of the PR's passes. */
const REVIEW_PRIVATE_SCAN_STEP = "10.4";
/** Stored scan status of a pass that has no check result. */
const SCAN_NOT_RECORDED = "not_recorded";
const REVIEW_MEASURED_STEPS = new Set([
  REVIEW_DISPATCH_STEP,
  REVIEW_RECORD_STEP,
  REVIEW_PRIVATE_SCAN_STEP,
]);

/** Parses a patch or review run's "org/repo#N" itemId; null for anything else. */
export function parsePrRef(
  itemId: string | null | undefined,
): { repo: string; pr: number } | null {
  const m = itemId?.match(/^([^\s#]+\/[^\s#]+)#(\d+)$/);
  return m ? { repo: m[1], pr: Number(m[2]) } : null;
}

/**
 * Max runs enriched concurrently in report(). Each enrichment makes up to 3
 * task-store calls and the task store sits on a small pg pool, so an unbounded
 * fan-out over a large window queues hundreds of requests.
 */
export const ENRICHMENT_CONCURRENCY = 4;

const DOCS_REFRESHER = "shipwright:docs-refresher";
const GENERAL_PURPOSE = "general-purpose";
const SPEC_COMPLIANCE_REVIEWER = "shipwright:spec-compliance-reviewer";
// Auxiliary subagents dispatched inside or around Step 5 that don't count as
// the implementation dispatch.
const NON_IMPLEMENTER_AGENTS = new Set([
  DOCS_REFRESHER,
  SPEC_COMPLIANCE_REVIEWER,
  "shipwright:researcher",
  "shipwright:code-reviewer",
]);

function isDispatchStep(step: RequiredStep): boolean {
  return step.measurable && step.proofOfRunning.startsWith("agent dispatch");
}

// Steps proven by task-store data instead of an agent dispatch.
const ENRICHMENT_STEPS = new Set(["2", "6", "8", "9", "9b", "10"]);

/**
 * Steps whose proof is the task or PR record as a whole (enrichment), not one
 * run's skill usage; the per-item rows cannot attribute them to a single run.
 */
function itemProofSteps(
  command: AdherenceCommand,
  steps: RequiredStep[],
): Set<string> {
  // Patch 4c.5 and review 11b are proven per run, by a write in its window.
  if (command !== "dev-task") return new Set();
  return new Set(
    steps
      .filter((s) => !isDispatchStep(s) && ENRICHMENT_STEPS.has(s.stepNumber))
      .map((s) => s.stepNumber),
  );
}

function isMeasuredStep(
  step: RequiredStep,
  command: AdherenceCommand = "dev-task",
): boolean {
  if (step.measurable && step.proofKind === "selfReported") return true;
  if (command === "merge") return false;
  if (command === "patch") {
    return step.measurable && PATCH_MEASURED_STEPS.has(step.stepNumber);
  }
  if (command === "review") {
    return step.measurable && REVIEW_MEASURED_STEPS.has(step.stepNumber);
  }
  return (
    isDispatchStep(step) ||
    (step.measurable && ENRICHMENT_STEPS.has(step.stepNumber))
  );
}

function evaluateEnrichedStep(
  stepNumber: string,
  e: RunEnrichment,
): boolean | null {
  switch (stepNumber) {
    // Absent stored proof reads unmeasured (null), never skipped.
    case "2":
      return e.task.startedAt != null ? true : null;
    case "6":
      return e.task.simplifyTotal != null ? true : null;
    case "8":
      if (e.checks.length === 0) return null;
      return e.checks.some(
        (c) => c.status === "ran_passed" || c.status === "ran_failed",
      );
    case "9":
      return e.task.pr != null || e.task.prCreatedAt != null ? true : null;
    case "9b":
      return e.task.ciFixAttempts != null ? true : null;
    case "10":
      return e.task.ciGateResult ? true : null;
    default:
      return null;
  }
}

function invocationsOf(rows: SkillUsageRow[], name: string): number {
  return rows
    .filter((r) => r.kind === "agent" && r.name === name)
    .reduce((n, r) => n + r.invocations, 0);
}

/**
 * Evaluates one run's per-step status from its skill-usage rows.
 * Step 5 ran = any implementer-type agent dispatch. Step 6.5 ran = a
 * spec-compliance-reviewer dispatch, or (legacy runs recorded before that
 * agent existed) a further general-purpose dispatch beyond the one Step 5
 * consumed (when Step 5 used the built-in implementer). Step 8.5 ran = a docs-refresher dispatch.
 */
function evaluateRun(
  steps: RequiredStep[],
  usage: SkillUsageRow[],
  enrichment?: RunEnrichment,
): RunStepResult[] {
  const gp = invocationsOf(usage, GENERAL_PURPOSE);
  const customImplementer = usage.some(
    (r) =>
      r.kind === "agent" &&
      r.invocations > 0 &&
      r.name !== GENERAL_PURPOSE &&
      !NON_IMPLEMENTER_AGENTS.has(r.name),
  );
  const step5Ran = gp >= 1 || customImplementer;
  const step5ConsumedGp = !customImplementer && gp >= 1 ? 1 : 0;

  return steps.map((step) => {
    if (!isDispatchStep(step)) {
      const enriched =
        enrichment && step.measurable
          ? evaluateEnrichedStep(step.stepNumber, enrichment)
          : null;
      if (enriched !== null) {
        return {
          stepNumber: step.stepNumber,
          status: enriched ? ("ran" as const) : ("skipped" as const),
        };
      }
      return { stepNumber: step.stepNumber, status: "unmeasured" as const };
    }
    let ran: boolean;
    switch (step.stepNumber) {
      case "5":
        ran = step5Ran;
        break;
      case "6.5":
        ran =
          invocationsOf(usage, SPEC_COMPLIANCE_REVIEWER) >= 1 ||
          gp >= step5ConsumedGp + 1;
        break;
      case "8.5":
        ran = invocationsOf(usage, DOCS_REFRESHER) >= 1;
        break;
      default:
        // Dispatch-proof step we have no mapping for: don't guess.
        return { stepNumber: step.stepNumber, status: "unmeasured" as const };
    }
    return {
      stepNumber: step.stepNumber,
      status: ran ? ("ran" as const) : ("skipped" as const),
    };
  });
}

/** Agent dispatches recorded in one run's skill usage. */
function agentDispatches(usage: SkillUsageRow[]): number {
  return usage
    .filter((r) => r.kind === "agent")
    .reduce((n, r) => n + r.invocations, 0);
}

/** One patch run's status for a step, by the path that run took. */
function patchRunStepStatus(
  step: RequiredStep,
  run: PatchRun,
): PatchStepStatus {
  if (!step.measurable) return "unmeasured";
  const lane = PATCH_DISPATCH_LANES[step.stepNumber];
  if (lane) {
    const status = patchDispatchStatus(
      derivePatchPath(run),
      lane,
      run.dispatches,
    );
    // A cut-off run may have been about to dispatch.
    return run.cutOff && status === "skipped" ? "unmeasured" : status;
  }
  const proof = PATCH_PROOF_STEPS[step.stepNumber];
  if (proof) return proof.status(derivePatchPath(run), proof.lane);
  return step.stepNumber === PATCH_UPSERT_STEP
    ? patchUpsertStatus(derivePatchPath(run))
    : "unmeasured";
}

/** Patch evaluation: every run scored alone, then the statuses combined. */
function evaluatePatchRuns(
  steps: RequiredStep[],
  runs: PatchRun[],
): RunStepResult[] {
  return steps.map((step) => ({
    stepNumber: step.stepNumber,
    status: combinePatchStatuses(runs.map((r) => patchRunStepStatus(step, r))),
  }));
}

/** Ids of the patch runs that skipped a step: only they can say why. */
function patchSkipRunIds(
  steps: RequiredStep[],
  runs: PatchRun[],
  stepNumber: string,
): string[] {
  const step = steps.find((s) => s.stepNumber === stepNumber);
  if (!step) return [];
  return runs
    .filter((r) => patchRunStepStatus(step, r) === "skipped")
    .flatMap((r) => r.ids);
}

/** Merge evaluation: every step is self-reported, so all start unmeasured. */
function evaluateMergeRun(steps: RequiredStep[]): RunStepResult[] {
  return steps.map((step) => ({
    stepNumber: step.stepNumber,
    status: "unmeasured" as const,
  }));
}

/**
 * Proof stored outside the run's skill usage (one-shot-evidence 5.1): the
 * steps the run stated it did, and the private-scan status of each recorded
 * review pass of the PR. Absent data reads unmeasured, never skipped.
 */
export interface StoredProof {
  stepsRan?: StepRan[];
  /** Patch only: the runs behind the row, the latest recorded one last. */
  patch?: PatchRun[];
  privateScanStatuses?: (string | null | undefined)[];
}

/** Does any stated `[step-ran:<id>]` line name this step? */
function statesStepRan(
  command: AdherenceCommand,
  step: RequiredStep,
  stepsRan: StepRan[],
): boolean {
  const aliases = STEP_ID_ALIASES[command]?.[step.stepNumber];
  return stepsRan.some((r) =>
    statedIdMatchesStep(r.step, step.stepNumber, aliases),
  );
}

/**
 * Applies stored proof over a run's dispatch/enrichment results: a selfReported
 * step reads ran when the run stated it, else unmeasured; review step 10.4
 * reads ran when a pass stored a scan status and none stored `not_recorded`,
 * else unmeasured with a reason. Neither can read skipped, so neither can make
 * a run non-adherent.
 */
function applyStoredProof(
  steps: RequiredStep[],
  results: RunStepResult[],
  command: AdherenceCommand,
  stored: StoredProof | undefined,
): RunStepResult[] {
  return results.map((r) => {
    const step = steps.find((s) => s.stepNumber === r.stepNumber);
    if (!step?.measurable) return r;
    if (step.proofKind === "selfReported") {
      return {
        ...r,
        status: statesStepRan(command, step, stored?.stepsRan ?? [])
          ? ("ran" as const)
          : ("unmeasured" as const),
      };
    }
    if (command === "review" && r.stepNumber === REVIEW_PRIVATE_SCAN_STEP) {
      const statuses = (stored?.privateScanStatuses ?? []).filter((v) => !!v);
      return statuses.length > 0 && !statuses.includes(SCAN_NOT_RECORDED)
        ? { ...r, status: "ran" as const }
        : {
            ...r,
            status: "unmeasured" as const,
            reason: REASON_NO_SCAN_STATUS,
          };
    }
    return r;
  });
}

/**
 * Steps a run stated it did, from its recorded events: per pass, the gate
 * record's (review, dev-task), else the closing-message event's (the only
 * record for patch and merge). A later pass states over an earlier one for the
 * same step.
 */
export function storedStepsRan(
  command: AdherenceCommand,
  keys: ReviewPassKey[],
  events: GateEventRow[] | undefined,
): StepRan[] {
  const byStep = new Map<string, StepRan>();
  for (const key of keys) {
    const gate = usesClosingEvents(command)
      ? null
      : matchGateEvent(events, key);
    const ran = gate?.stepsRan ?? matchClosingEvent(events, key.ids)?.stepsRan;
    for (const r of ran ?? []) byStep.set(r.step, r);
  }
  return [...byStep.values()];
}

export const DEFAULT_REVIEWER_TYPE = "shipwright:code-reviewer";

/**
 * Reviewer subagent types a review run must dispatch, from the agent's
 * phaseMethodology.review value (comma-separated, entries may carry an
 * `@model` suffix). Unset/blank falls back to the default code-reviewer.
 */
export function requiredReviewerTypes(configured?: string | null): string[] {
  const types = (configured ?? "")
    .split(",")
    .map((e) =>
      e
        .trim()
        .replace(/@[^@]*$/, "")
        .trim(),
    )
    .filter((e) => e !== "");
  return types.length > 0 ? [...new Set(types)] : [DEFAULT_REVIEWER_TYPE];
}

/** Required reviewer types with no recorded dispatch, in configured order. */
export function missingReviewerTypes(
  required: string[],
  usage: SkillUsageRow[],
): string[] {
  return required.filter(
    (t) =>
      !usage.some(
        (r) => r.kind === "agent" && r.name === t && r.invocations > 0,
      ),
  );
}

/** One recorded review pass: what a gate event is matched against. */
export interface ReviewPassKey {
  ids: string[];
  startedAt: Date | null;
  completedAt: Date | null;
}

/** Step 7 result of a review: ran / skipped / unmeasured (list not known). */
export interface ReviewDispatchScore {
  status: "ran" | "skipped" | "unmeasured";
  /** Reviewer types missing when skipped; empty otherwise. */
  missing: string[];
}

/**
 * Review dispatch (step 7) judged against the reviewer list in force when the
 * review ran (adherence-reasons 3.5). Each recorded pass is matched to the
 * gate event recorded when it ended, which was judged against that list.
 * With at least one recorded pass or miss, the types recorded missing on any
 * pass and not dispatched in any pass of the item are missing. With none
 * recorded the list in force is not known: every current type dispatched
 * reads ran, no reviewer dispatched reads skipped, anything between reads
 * unmeasured.
 */
export function scoreReviewDispatch(input: {
  passes: ReviewPassKey[];
  events: GateEventRow[] | undefined;
  /** Skill usage summed over the passes. */
  usage: SkillUsageRow[];
  /** Types of the list as configured now. */
  currentTypes: string[];
}): ReviewDispatchScore {
  const { passes, events, usage, currentTypes } = input;
  const recorded = passes
    .map((p) => matchGateEvent(events, p))
    .filter(
      (m): m is GateMatch =>
        m !== null && (m.outcome === "pass" || m.outcome === "miss"),
    );
  if (recorded.length > 0) {
    const recordedMissing = [
      ...new Set(
        recorded.flatMap((m) =>
          m.outcome === "miss" ? (m.missing ?? []) : [],
        ),
      ),
    ];
    const missing = missingReviewerTypes(recordedMissing, usage);
    return missing.length === 0
      ? { status: "ran", missing: [] }
      : { status: "skipped", missing };
  }
  const missingNow = missingReviewerTypes(currentTypes, usage);
  if (missingNow.length === 0) return { status: "ran", missing: [] };
  if (reviewerDispatchCount(usage) === 0) {
    return { status: "skipped", missing: missingNow };
  }
  return { status: "unmeasured", missing: [] };
}

/**
 * Review evaluation (DTA-10.2, per-type since adherence-platform 3.3): Step 7
 * = the review dispatched the reviewer list in force when it ran (see
 * scoreReviewDispatch); 11b = the run wrote `complete` on the PR record (see
 * completedInRun), else unmeasured, never skipped. Everything else unmeasured.
 */
function evaluateReviewRun(
  steps: RequiredStep[],
  dispatch: ReviewDispatchScore,
  completed: boolean,
): RunStepResult[] {
  return steps.map((step) => {
    let status: RunStepResult["status"] = "unmeasured";
    if (step.measurable && step.stepNumber === REVIEW_DISPATCH_STEP) {
      status = dispatch.status;
    } else if (
      step.measurable &&
      step.stepNumber === REVIEW_RECORD_STEP &&
      completed
    ) {
      status = "ran";
    }
    return { stepNumber: step.stepNumber, status };
  });
}

/** Is `at` within the pass, start and end included? No end, no window. */
function inPassWindow(at: number, pass: ReviewPassKey): boolean {
  if (!pass.startedAt || !pass.completedAt) return false;
  return at >= pass.startedAt.getTime() && at <= pass.completedAt.getTime();
}

/**
 * Did the run itself write `complete` on the PR record? The events carry no
 * run id, so they are matched by time. No grace after the end (unlike a
 * runId-less gate): the run makes the call, and a grace would take the write of
 * a pass that started right after it. A write inside the window of another
 * run of the item too (overlapping runs) is not attributed.
 */
function completedInRun(
  events: GateEventRow[],
  passes: ReviewPassKey[],
  otherPasses: ReviewPassKey[],
): boolean {
  return events.some((e) => {
    if (e.method !== PR_COMPLETE_METHOD || !e.at) return false;
    const at = new Date(e.at).getTime();
    return (
      passes.some((p) => inPassWindow(at, p)) &&
      !otherPasses.some((p) => inPassWindow(at, p))
    );
  });
}

export interface CronRunRow {
  id: string;
  agentId?: string | null;
  itemId: string | null;
  /** Claude session id of the run; a stalled run and its resume share one. */
  sessionId?: string | null;
  contextFingerprint: string | null;
  commandVariant?: string | null;
  /** Plugin version the run reported; null for older agent builds. */
  pluginVersion?: string | null;
  skillUsage: SkillUsageRow[];
  modelBreakdown?: ModelBreakdownRow[];
  startedAt?: Date | null;
  completedAt?: Date | null;
  /** Assistant turns; null for runs reported by older agent builds. */
  turns?: number | null;
  /** First-turn context tokens; null for resumed sessions. */
  baselineContextTokens?: number | null;
  /** Wall-clock ms; derived from startedAt/completedAt, summed on merge. */
  durationMs?: number | null;
  /** Set by mergeRunRows: how many merged rows had a lost record. */
  lostRecordRows?: number;
  /** Set by mergeRunRows: how many rows were merged into this one. */
  mergedRows?: number;
  /** Set by mergeRunRows: the latest row with a record never completed. */
  cutOff?: boolean;
}

/**
 * A row whose record was lost: it never completed (completedAt null) and has
 * no skill usage, so whatever it dispatched is unknown. Covers a run cut off
 * by an agent restart and one still running. Strict `=== null`: a row that
 * does not carry completedAt at all is not judged lost.
 */
export function hasLostRecord(row: CronRunRow): boolean {
  return row.completedAt === null && row.skillUsage.length === 0;
}

function rowDurationMs(row: CronRunRow): number | null {
  if (row.durationMs !== undefined) return row.durationMs;
  if (!row.startedAt || !row.completedAt) return null;
  return row.completedAt.getTime() - row.startedAt.getTime();
}

/** Sum of the non-null values; null when every value is null. */
function sumKnown(a: number | null | undefined, b: number | null | undefined) {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return a + b;
}

/**
 * Collapses rows that belong to one logical run. Task-bearing rows sharing an
 * itemId (a stalled run and its resume, SPL-2.8) merge into one: skill usage
 * is summed by kind+name, and id/contextFingerprint/commandVariant come from
 * the latest row (input is startedAt-ascending), falling back to the most
 * recent earlier non-null value. Silent ticks (itemId null) stay separate.
 * Output preserves first-appearance order.
 */
export function mergeRunRows(rows: CronRunRow[]): CronRunRow[] {
  return groupRunRows(rows, (r) => r.itemId).map(mergeRunGroup);
}

/**
 * Per-item rows merge only runs of one session: a stalled run and its resume
 * share a sessionId; separate passes, patch runs or a re-run in a new session
 * do not. Rows with no sessionId (or no item) stay on their own.
 */
function sessionKey(r: CronRunRow): string | null {
  return r.itemId != null && r.sessionId ? `${r.itemId}\0${r.sessionId}` : null;
}

/** Groups rows by key, first-appearance order; a null key is its own group. */
function groupRunRows(
  rows: CronRunRow[],
  keyOf: (r: CronRunRow) => string | null,
): CronRunRow[][] {
  const out: CronRunRow[][] = [];
  const byKey = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row);
    const idx = key == null ? undefined : byKey.get(key);
    if (idx === undefined) {
      if (key != null) byKey.set(key, out.length);
      out.push([row]);
    } else {
      out[idx].push(row);
    }
  }
  return out;
}

/** Folds one group (startedAt-ascending) into a single logical run. */
function mergeRunGroup(group: CronRunRow[]): CronRunRow {
  return {
    ...foldRunGroup(group),
    lostRecordRows: group.filter(hasLostRecord).length,
    mergedRows: group.length,
    // A lost row says nothing either way, so the latest recorded one decides.
    cutOff: group.filter((r) => !hasLostRecord(r)).at(-1)?.completedAt === null,
  };
}

function foldRunGroup(group: CronRunRow[]): CronRunRow {
  const first = group[0];
  let cur: CronRunRow = {
    ...first,
    skillUsage: [...first.skillUsage],
    modelBreakdown: [...(first.modelBreakdown ?? [])],
    durationMs: rowDurationMs(first),
  };
  for (const row of group.slice(1)) {
    const prev = cur;
    const usage = new Map<string, SkillUsageRow>();
    for (const u of [...prev.skillUsage, ...row.skillUsage]) {
      const k = `${u.kind}\0${u.name}`;
      const have = usage.get(k);
      usage.set(k, {
        ...u,
        model: u.model ?? have?.model ?? null,
        invocations: (have?.invocations ?? 0) + u.invocations,
      });
    }
    cur = {
      id: row.id,
      agentId: row.agentId ?? prev.agentId ?? null,
      itemId: row.itemId,
      contextFingerprint: row.contextFingerprint ?? prev.contextFingerprint,
      commandVariant: row.commandVariant ?? prev.commandVariant ?? null,
      pluginVersion: row.pluginVersion ?? prev.pluginVersion ?? null,
      skillUsage: [...usage.values()],
      modelBreakdown: [
        ...(prev.modelBreakdown ?? []),
        ...(row.modelBreakdown ?? []),
      ],
      turns: sumKnown(prev.turns, row.turns),
      durationMs: sumKnown(prev.durationMs, rowDurationMs(row)),
      // The run starts with its first row and ends with its latest one; a
      // latest row that never completed leaves completedAt null.
      startedAt: prev.startedAt,
      completedAt: row.completedAt,
      // The first row holds the true first turn; resumed rows report null.
      baselineContextTokens:
        prev.baselineContextTokens ?? row.baselineContextTokens ?? null,
    };
  }
  return cur;
}

function sumUsage(rows?: ModelBreakdownRow[]): ModelBreakdownRow | null {
  if (!rows || rows.length === 0) return null;
  const t: ModelBreakdownRow = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
  };
  for (const r of rows) {
    t.inputTokens += r.inputTokens;
    t.outputTokens += r.outputTokens;
    t.cacheReadTokens += r.cacheReadTokens;
    t.cacheCreationTokens += r.cacheCreationTokens;
    t.costUsd += r.costUsd;
  }
  return t;
}

/**
 * Whether a merged run's missing dispatches are unknown for this command. Any
 * command: the run is cut off. Otherwise, for lost records, dev-task: any row
 * lost (the work may have been done there, and a later run found it done).
 * review and patch: every pass stands alone, so lost rows are ignored and the
 * item is lost only when all of its rows are.
 */
function runLostRecord(
  command: AdherenceCommand,
  run: { lostRecordRows?: number; mergedRows?: number; cutOff?: boolean },
): boolean {
  if (run.cutOff) return true;
  const lostRows = run.lostRecordRows ?? 0;
  if (lostRows === 0) return false;
  return command === "dev-task" || lostRows === (run.mergedRows ?? lostRows);
}

/** Is this step proven by an agent dispatch (the proof a lost record erases)? */
export function isDispatchProvenStep(
  steps: RequiredStep[],
  stepNumber: string,
  command: AdherenceCommand,
): boolean {
  const step = steps.find((s) => s.stepNumber === stepNumber);
  if (!step) return false;
  if (command === "merge") return false;
  if (command === "patch") {
    return step.measurable && stepNumber in PATCH_DISPATCH_LANES;
  }
  if (command === "review") {
    return step.measurable && stepNumber === REVIEW_DISPATCH_STEP;
  }
  return isDispatchStep(step);
}

export function buildRunAdherence(
  steps: RequiredStep[],
  run: {
    id: string;
    agentId?: string | null;
    itemId: string | null;
    contextFingerprint: string | null;
    commandVariant?: string | null;
    modelBreakdown?: ModelBreakdownRow[];
    turns?: number | null;
    durationMs?: number | null;
    baselineContextTokens?: number | null;
    lostRecordRows?: number;
    mergedRows?: number;
    cutOff?: boolean;
  },
  usage: SkillUsageRow[],
  enrichment?: RunEnrichment,
  command: AdherenceCommand = "dev-task",
  /** phaseMethodology.review for the run's agent; review scoring only. */
  configuredReviewers?: string | null,
  /**
   * Review only: the item's PR events (gate records and complete writes), the
   * run's recorded passes they are matched to, and the item's passes of other
   * runs. Without it the run is its own single pass and no events are known.
   */
  reviewContext?: {
    passes: ReviewPassKey[];
    events: GateEventRow[];
    otherPasses?: ReviewPassKey[];
  },
  /** Proof stored outside skill usage (selfReported steps, review 10.4). */
  stored?: StoredProof,
): RunAdherence {
  const requiredTypes = requiredReviewerTypes(configuredReviewers);
  const dispatch: ReviewDispatchScore | undefined =
    command === "review"
      ? scoreReviewDispatch({
          passes: reviewContext?.passes ?? [
            {
              ids: [run.id],
              startedAt: null,
              completedAt: null,
            },
          ],
          events: reviewContext?.events,
          usage,
          currentTypes: requiredTypes,
        })
      : undefined;
  // With no stored runs the row is its own single run.
  const patchRuns: PatchRun[] = stored?.patch ?? [
    {
      ids: [run.id],
      stepsRan: stored?.stepsRan ?? [],
      windows: [],
      dispatches: agentDispatches(usage),
      cutOff: run.cutOff ?? false,
    },
  ];
  const evaluated = applyStoredProof(
    steps,
    command === "merge"
      ? evaluateMergeRun(steps)
      : command === "patch"
        ? evaluatePatchRuns(steps, patchRuns)
        : dispatch
          ? evaluateReviewRun(
              steps,
              dispatch,
              completedInRun(
                reviewContext?.events ?? [],
                reviewContext?.passes ?? [],
                reviewContext?.otherPasses ?? [],
              ),
            )
          : evaluateRun(steps, usage, enrichment),
    command,
    stored,
  );
  const lostRecord = runLostRecord(command, run);
  const results = lostRecord
    ? evaluated.map((r) =>
        r.status === "skipped" &&
        isDispatchProvenStep(steps, r.stepNumber, command)
          ? { ...r, status: "unmeasured" as const }
          : r,
      )
    : evaluated;
  const heldSkips = evaluated.filter(
    (r, i) =>
      r.status === "skipped" &&
      results[i].status === "unmeasured" &&
      steps.find((s) => s.stepNumber === r.stepNumber)?.mandatory,
  ).length;
  // A lost or cut-off patch run with no surviving dispatch is held whatever its
  // path: which dispatch it owed is part of what the lost record may have
  // shown. An earlier run's dispatch says nothing about it.
  const heldPatchRun =
    lostRecord && command === "patch" && patchRuns.at(-1)?.dispatches === 0;
  const unmeasuredByLoss = heldSkips + Number(heldPatchRun);
  // A review whose step 7 could not be judged (list at the time not known).
  const unmeasuredByList =
    dispatch?.status === "unmeasured" &&
    steps.find((s) => s.stepNumber === REVIEW_DISPATCH_STEP)?.mandatory
      ? 1
      : 0;
  const notJudgedSteps = unmeasuredByLoss + unmeasuredByList;
  const missingSteps = results
    .filter(
      (r) =>
        r.status === "skipped" &&
        steps.find((s) => s.stepNumber === r.stepNumber)?.mandatory,
    )
    .map((r) => r.stepNumber);
  return {
    runId: run.id,
    agentId: run.agentId ?? null,
    itemId: run.itemId,
    contextFingerprint: run.contextFingerprint,
    commandVariant: run.commandVariant ?? null,
    taskBearing: run.itemId !== null,
    usage: sumUsage(run.modelBreakdown),
    turns: run.turns ?? null,
    durationMs: run.durationMs ?? null,
    contextTokens: run.baselineContextTokens ?? null,
    steps: results,
    adherent: missingSteps.length === 0 && notJudgedSteps === 0,
    missingSteps,
    ...(lostRecord ? { lostRecord: true as const } : {}),
    ...(notJudgedSteps > 0 && missingSteps.length === 0
      ? { notJudged: true as const }
      : {}),
    ...(command === "review" && missingSteps.includes(REVIEW_DISPATCH_STEP)
      ? { missingReviewerTypes: dispatch?.missing ?? [] }
      : {}),
  };
}

function mean(values: number[]): number | null {
  return values.length === 0
    ? null
    : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Minimal row shape arm membership is judged on (runs or raw cron rows). */
export interface ArmKeyRow {
  itemId: string | null;
  contextFingerprint: string | null;
  commandVariant?: string | null;
}

/** Distinct itemIds of task-bearing rows → set of keys they ran under. */
function keysByTask(
  runs: ArmKeyRow[],
  key: (r: ArmKeyRow) => string | null,
): Map<string, Set<string | null>> {
  const m = new Map<string, Set<string | null>>();
  for (const r of runs) {
    if (r.itemId === null) continue;
    const set = m.get(r.itemId) ?? new Set<string | null>();
    set.add(key(r));
    m.set(r.itemId, set);
  }
  return m;
}

function computeOutcomes(
  itemIds: Iterable<string>,
  enrichments: Map<string, RunEnrichment | undefined> | undefined,
): OutcomeMetrics {
  let tasks = 0;
  const patch: number[] = [];
  const review: number[] = [];
  const ci: number[] = [];
  for (const id of itemIds) {
    const e = enrichments?.get(id);
    if (!e) continue;
    tasks++;
    if (e.pr) {
      if (e.pr.patchCycles != null) patch.push(e.pr.patchCycles);
      if (e.pr.reviewCycles != null) review.push(e.pr.reviewCycles);
    }
    if (e.task.ciFixAttempts != null) ci.push(e.task.ciFixAttempts);
  }
  const share = (pred: (n: number) => boolean) =>
    patch.length === 0 ? null : patch.filter(pred).length / patch.length;
  return {
    tasks,
    prs: patch.length,
    meanPatchCycles: mean(patch),
    shareZeroPatchCycles: share((n) => n === 0),
    shareTwoPlusPatchCycles: share((n) => n >= 2),
    meanReviewCycles: mean(review),
    ciFirstPassRate:
      ci.length === 0 ? null : ci.filter((n) => n === 0).length / ci.length,
    meanCiFixAttempts: mean(ci),
  };
}

function meanMetric(values: (number | null)[]): MeanMetric {
  const known = values.filter((v): v is number => v !== null);
  return {
    n: known.length,
    missing: values.length - known.length,
    mean: mean(known),
  };
}

function computeEffort(runs: RunAdherence[]): EffortMetrics {
  return {
    turns: meanMetric(runs.map((r) => r.turns)),
    durationMs: meanMetric(runs.map((r) => r.durationMs)),
    contextTokens: meanMetric(runs.map((r) => r.contextTokens)),
  };
}

function computeCost(runs: RunAdherence[]): CostMetrics {
  const used = runs.flatMap((r) => (r.usage ? [r.usage] : []));
  const sum = (f: (u: ModelBreakdownRow) => number) =>
    used.reduce((n, u) => n + f(u), 0);
  const totalCostUsd = sum((u) => u.costUsd);
  return {
    runsWithCost: used.length,
    totalCostUsd,
    meanCostUsd: used.length === 0 ? null : totalCostUsd / used.length,
    inputTokens: sum((u) => u.inputTokens),
    outputTokens: sum((u) => u.outputTokens),
    cacheReadTokens: sum((u) => u.cacheReadTokens),
    cacheCreationTokens: sum((u) => u.cacheCreationTokens),
  };
}

function computePatchGuardrails(
  itemIds: Iterable<string>,
  enrichments: Map<string, RunEnrichment | undefined> | undefined,
): PatchGuardrails {
  const cycles: number[] = [];
  const patchedCi: number[] = [];
  for (const id of itemIds) {
    const pr = enrichments?.get(id)?.pr;
    if (!pr || pr.patchCycles == null) continue;
    cycles.push(pr.patchCycles);
    if (pr.patchCycles > 0 && pr.consecutiveCiFailureCount != null) {
      patchedCi.push(pr.consecutiveCiFailureCount);
    }
  }
  return {
    prs: cycles.length,
    repeatPatchRate:
      cycles.length === 0
        ? null
        : cycles.filter((n) => n >= 2).length / cycles.length,
    ciGreenAfterPatchRate:
      patchedCi.length === 0
        ? null
        : patchedCi.filter((n) => n === 0).length / patchedCi.length,
    meanPatchCycles: mean(cycles),
  };
}

function computeReviewGuardrails(
  itemIds: Iterable<string>,
  enrichments: Map<string, RunEnrichment | undefined> | undefined,
): ReviewGuardrails {
  const cycles: number[] = [];
  let cleanFirstPass = 0;
  for (const id of itemIds) {
    const pr = enrichments?.get(id)?.pr;
    if (!pr || pr.reviewCycles == null || pr.reviewCycles < 1) continue;
    cycles.push(pr.reviewCycles);
    if (pr.reviewCycles === 1 && pr.reviewState === "approved")
      cleanFirstPass++;
  }
  return {
    prs: cycles.length,
    repeatReviewRate:
      cycles.length === 0
        ? null
        : cycles.filter((n) => n > 1).length / cycles.length,
    cleanFirstPassApproveRate:
      cycles.length === 0 ? null : cleanFirstPass / cycles.length,
    meanReviewCycles: mean(cycles),
  };
}

function summarize(
  steps: RequiredStep[],
  runs: RunAdherence[],
  variant: string | null,
  outcomes: OutcomeMetrics,
  cost: CostMetrics,
  effort: EffortMetrics,
  guardrails: PatchGuardrails | undefined,
  reviewGuardrails: ReviewGuardrails | undefined,
  command: AdherenceCommand = "dev-task",
): AdherenceSeries {
  // Runs not judged (a lost or cut-off record) are neither adherent nor non-adherent:
  // they stay out of the run counts, but their other steps still count below.
  const judged = runs.filter((r) => !r.notJudged);
  const adherentRuns = judged.filter((r) => r.adherent).length;
  return {
    variant,
    runs: judged.length,
    adherentRuns,
    adherenceRate: judged.length === 0 ? null : adherentRuns / judged.length,
    outcomes,
    cost,
    effort,
    ...(guardrails ? { patchGuardrails: guardrails } : {}),
    ...(reviewGuardrails ? { reviewGuardrails } : {}),
    steps: steps.map((step) => {
      let ran = 0;
      let skipped = 0;
      for (const run of runs) {
        const s = run.steps.find((x) => x.stepNumber === step.stepNumber);
        if (s?.status === "ran") ran++;
        else if (s?.status === "skipped") skipped++;
      }
      const total = ran + skipped;
      return {
        stepNumber: step.stepNumber,
        title: step.title,
        mandatory: step.mandatory,
        measured: isMeasuredStep(step, command),
        ran,
        skipped,
        ...countSkippedReasons(runs, step.stepNumber),
        rate: total === 0 ? null : ran / total,
      };
    }),
  };
}

function groupBy(
  runs: RunAdherence[],
  key: (r: RunAdherence) => string | null,
): Map<string | null, RunAdherence[]> {
  const groups = new Map<string | null, RunAdherence[]>();
  for (const r of runs) {
    const g = groups.get(key(r)) ?? [];
    g.push(r);
    groups.set(key(r), g);
  }
  return groups;
}

function postedCommentTable(runs: RunAdherence[]) {
  const rows: PostedCommentRow[] = runs
    .filter((r) => r.postedComment)
    .map((r) => ({
      runId: r.runId,
      itemId: r.itemId,
      agentId: r.agentId ?? null,
      ...(r.postedComment as PostedCommentScore),
    }));
  const flagged = (check: PostedCommentFlag["check"]) =>
    rows.filter((r) => r.flags.some((f) => f.check === check)).length;
  return {
    rows,
    summary: {
      runs: rows.length,
      posted: rows.filter((r) => r.posted).length,
      adherent: rows.filter((r) => r.adherent === true).length,
      flagged: {
        verdict: flagged("verdict"),
        reviewers: flagged("reviewers"),
        commentId: flagged("commentId"),
      },
    },
  };
}

export function buildReport(
  steps: RequiredStep[],
  runs: RunAdherence[],
  enrichments?: Map<string, RunEnrichment | undefined>,
  command: AdherenceCommand = "dev-task",
  /**
   * Rows arm membership is judged on; defaults to `runs`. The service passes
   * the raw pre-merge cron rows so cross-arm retries stay visible as mixed.
   */
  armRows?: ArmKeyRow[],
): AdherenceReport {
  const taskBearing = runs.filter((r) => r.taskBearing);
  const keyRows = armRows ?? taskBearing;

  // Outcomes for one series: tasks whose runs ALL share `seriesKey` in the
  // given dimension (a task spanning several keys belongs to no series).
  const outcomesFor = (
    keys: Map<string, Set<string | null>>,
    seriesKey: string | null,
  ): OutcomeMetrics =>
    computeOutcomes(
      [...keys]
        .filter(([, set]) => set.size === 1 && set.has(seriesKey))
        .map(([id]) => id),
      enrichments,
    );

  const fpKeys = keysByTask(keyRows, (r) => r.contextFingerprint);
  const cvKeys = keysByTask(keyRows, (r) => r.commandVariant ?? null);
  const allIds = [...cvKeys.keys()];
  const mixedTasks = [...cvKeys.values()].filter((s) => s.size > 1).length;

  const isPatch = command === "patch";
  const isMerge = command === "merge";
  const isReview = command === "review";
  const singleArmIds = (
    keys: Map<string, Set<string | null>>,
    seriesKey: string | null,
  ) =>
    [...keys]
      .filter(([, set]) => set.size === 1 && set.has(seriesKey))
      .map(([id]) => id);
  const guardrailsFor = (ids: string[]) =>
    isPatch ? computePatchGuardrails(ids, enrichments) : undefined;
  const reviewGuardrailsFor = (ids: string[]) =>
    isReview ? computeReviewGuardrails(ids, enrichments) : undefined;
  // Cost counts a run only when its task stayed in one arm (silent ticks have
  // no task and no cost worth attributing).
  const singleArmRuns = (
    rs: RunAdherence[],
    keys: Map<string, Set<string | null>>,
  ) => rs.filter((r) => r.itemId !== null && keys.get(r.itemId)?.size === 1);
  const costFor = (rs: RunAdherence[], keys: Map<string, Set<string | null>>) =>
    computeCost(singleArmRuns(rs, keys));
  const effortFor = (
    rs: RunAdherence[],
    keys: Map<string, Set<string | null>>,
  ) => computeEffort(singleArmRuns(rs, keys));

  // Per-arm samples for the verdict: single-arm tasks only, like arm cost.
  const armSample = (arm: "default" | "alternate"): AbArmSample => {
    const rs = singleArmRuns(
      taskBearing.filter((r) => r.commandVariant === arm),
      cvKeys,
    );
    const patchCycles: number[] = [];
    for (const id of singleArmIds(cvKeys, arm)) {
      const c = enrichments?.get(id)?.pr?.patchCycles;
      if (c != null) patchCycles.push(c);
    }
    const known = (vs: (number | null | undefined)[]) =>
      vs.filter((v): v is number => v != null);
    const judged = rs.filter((r) => !r.notJudged);
    return {
      runs: judged.length,
      adherentRuns: judged.filter((r) => r.adherent).length,
      patchCycles,
      turns: known(rs.map((r) => r.turns)),
      contextTokens: known(rs.map((r) => r.contextTokens)),
      costUsd: known(rs.map((r) => r.usage?.costUsd)),
    };
  };

  return {
    ...(command === "dev-task" ? {} : { command }),
    disclaimer: ADHERENCE_DISCLAIMER,
    counts: {
      totalRuns: runs.length,
      taskBearingRuns: taskBearing.length,
      silentTicks: runs.length - taskBearing.length,
      mixedTasks,
      notJudgedRuns: taskBearing.filter((r) => r.notJudged).length,
      ...(isPatch || isReview || isMerge ? { mixedPrs: mixedTasks } : {}),
    },
    runs,
    // Overall spans every arm, so it keeps every task, mixed or not.
    overall: summarize(
      steps,
      taskBearing,
      null,
      computeOutcomes(allIds, enrichments),
      computeCost(taskBearing),
      computeEffort(taskBearing),
      guardrailsFor(allIds),
      reviewGuardrailsFor(allIds),
      command,
    ),
    byVariant: [...groupBy(taskBearing, (r) => r.contextFingerprint)].map(
      ([variant, rs]) =>
        summarize(
          steps,
          rs,
          variant,
          outcomesFor(fpKeys, variant),
          costFor(rs, fpKeys),
          effortFor(rs, fpKeys),
          guardrailsFor(singleArmIds(fpKeys, variant)),
          reviewGuardrailsFor(singleArmIds(fpKeys, variant)),
          command,
        ),
    ),
    byCommandVariant: [...groupBy(taskBearing, (r) => r.commandVariant)]
      .sort(([a], [b]) => (a ?? "\uffff").localeCompare(b ?? "\uffff"))
      .map(([commandVariant, rs]) => {
        const { variant: _variant, ...series } = summarize(
          steps,
          rs,
          commandVariant,
          outcomesFor(cvKeys, commandVariant),
          costFor(rs, cvKeys),
          effortFor(rs, cvKeys),
          guardrailsFor(singleArmIds(cvKeys, commandVariant)),
          reviewGuardrailsFor(singleArmIds(cvKeys, commandVariant)),
          command,
        );
        return { commandVariant, ...series };
      }),
    abVerdict: computeAbVerdict(armSample("default"), armSample("alternate")),
    ...(isReview ? { postedComments: postedCommentTable(runs) } : {}),
    ...(usesClosingEvents(command)
      ? {}
      : {
          gate: aggregateGate(
            taskBearing.map((r) => ({
              agentId: r.agentId ?? null,
              phase: r.gatePhase ?? command,
              outcome: r.gate ?? "unrecorded",
              verifierRan: r.verifierRan ?? false,
              reviewerDispatches: r.reviewerDispatches ?? 0,
            })),
          ),
        }),
  };
}

/** Options of AdherenceService.report; omitted = the detailed report. */
export interface AdherenceReportOptions {
  /**
   * Only runs of this account's agents, and every task-store read narrowed to
   * the account. Required: `ALL_ACCOUNTS` (platform callers) reads every
   * account; a single-account scope never sees another account's runs.
   */
  scope: AccountScope;
  /**
   * Read the task-store facts once for the window (getAdherenceFacts) instead
   * of per run, so requests stay bounded. Step scoring is unchanged; the
   * per-run gate and posted-review reads are skipped, so the report carries
   * no `gate` or `postedComments`. `itemRuns` (`allItemRuns` / `itemId`) is
   * built from the facts too, with no per-item read and no did-nothing runs.
   */
  bulk?: boolean;
  /**
   * With `bulk`: the window's facts, already read (AdherenceService
   * .readFacts), instead of reading them again. The summary and the
   * skipped-steps read read them once and share them across their commands.
   * `null` = the read failed.
   */
  facts?: BulkFacts | null;
  /**
   * Leave out the per-model token breakdown (cost inputs), one fewer
   * relation read over every run in the window. For callers that reduce the
   * report to step counts (the summary), which never read cost.
   */
  skipCost?: boolean;
  /**
   * Detailed report only: an item id (task id or PR record id). The report is
   * limited to that item's runs and gains `itemRuns`, oldest first, which also
   * lists did-nothing runs (never counted in a rate; left out with `bulk`).
   * Exempt runs are scored runs, counted in the rates as before, labelled
   * `exempt` on their row.
   */
  itemId?: string;
  /**
   * Build `itemRuns` for every run in the window, not one item's (the
   * all-runs read and the skipped-steps read use it). Ignored when `itemId` is
   * set.
   */
  allItemRuns?: boolean;
}

/** The result of one bulk task-store read for a window. */
export interface BulkFacts {
  facts: AdherenceFactsInput;
}

/**
 * Enrichment per itemId built from bulk facts, matching what the per-run
 * reads would return: the first task / PR record seen for an id (the per-run
 * PR lookup takes the first row of the same list), a task's checks, and for
 * patch/review the PR named by the itemId (or by its task).
 */
/**
 * Passes among a review item's raw rows that have a record, completed or cut
 * off (lost records excluded).
 */
export function reviewPassKeys(rows: CronRunRow[]): ReviewPassKey[] {
  return rows
    .filter((r) => !hasLostRecord(r))
    .map((r) => ({
      ids: [r.id],
      startedAt: r.startedAt ?? null,
      completedAt: r.completedAt ?? null,
    }));
}

/** The one key of a non-review item's merged run (`group`: its raw rows). */
function mergedRunKey(group: CronRunRow[]): ReviewPassKey {
  return {
    ids: group.map((r) => r.id),
    startedAt: group[0]?.startedAt ?? null,
    completedAt: group.at(-1)?.completedAt ?? null,
  };
}

/**
 * The keys a non-review item's stated steps are read with. Patch: one per run
 * of the group, since each patch run stands alone and records its own closing
 * message. Otherwise the one merged key.
 */
function statedStepKeys(
  command: AdherenceCommand,
  group: CronRunRow[],
): ReviewPassKey[] {
  return command === "patch"
    ? group.map((r) => mergedRunKey([r]))
    : [mergedRunKey(group)];
}

/** Key of a PR in the bulk event maps: the run's PR ref, else its item id. */
function prEventKey(
  itemId: string,
  enrichment: RunEnrichment | undefined,
): string {
  const t = enrichment?.task;
  return t?.repo && t.pr != null ? `${t.repo}#${t.pr}` : itemId;
}

/** Events grouped by owner key into `out`, keeping their order. */
function groupEvents<E>(
  events: E[] | undefined,
  keyOf: (event: E) => string,
  toRow: (event: E) => GateEventRow,
  out = new Map<string, GateEventRow[]>(),
): Map<string, GateEventRow[]> {
  for (const e of events ?? []) {
    const key = keyOf(e);
    const list = out.get(key) ?? [];
    list.push(toRow(e));
    out.set(key, list);
  }
  return out;
}

/** Gate events of the bulk read grouped by `repo#number`. */
export function gateEventsByPr(
  facts: AdherenceFactsInput,
): Map<string, GateEventRow[]> {
  return groupEvents(
    facts.gateEvents,
    (e) => `${e.repo}#${e.prNumber}`,
    (e) => e,
  );
}

/** Run facts of the bulk read by `repo#number`. */
function runFactsByPr(
  facts: Pick<AdherenceFactsInput, "prRunFacts">,
): Map<string, AdherenceFactPrRunFacts> {
  return new Map(
    (facts.prRunFacts ?? []).map((f) => [`${f.repo}#${f.prNumber}`, f]),
  );
}

/**
 * The bulk read's events that carry stated reasons, per owner: gate events and
 * closing-message events together, in the event-row shape the matchers read.
 * PR events also carry the complete writes (step 11b); scan statuses (10.4)
 * are kept beside them.
 */
interface BulkEvents {
  /** By task id (dev-task). */
  taskEvents: Map<string, GateEventRow[]>;
  /** By `repo#number` (review, patch, merge). */
  prEvents: Map<string, GateEventRow[]>;
  /** By `repo#number` (patch). */
  prRunFacts: Map<string, AdherenceFactPrRunFacts>;
  /** By `repo#number`; no entry when the facts carry no statuses. */
  scanStatuses: Map<string, string[]>;
}

const closingEventRow = ({
  runId,
  statedReasons,
  stepsRan,
}: ClosingEventFact): GateEventRow => ({
  field: CLOSING_MESSAGE_FIELD,
  method: CLOSING_MESSAGE_METHOD,
  newValue: JSON.stringify({ runId, statedReasons, stepsRan }),
});

function bulkEventsFromFacts(facts: AdherenceFactsInput): BulkEvents {
  const byTask = (e: { taskId: string }) => e.taskId;
  const taskEvents = groupEvents(facts.taskGateEvents, byTask, (e) => e);
  groupEvents(facts.taskClosingEvents, byTask, closingEventRow, taskEvents);
  const prEvents = gateEventsByPr(facts);
  groupEvents(
    facts.prClosingEvents,
    (e) => `${e.repo}#${e.prNumber}`,
    closingEventRow,
    prEvents,
  );
  const scanStatuses = new Map<string, string[]>();
  for (const f of facts.prRunFacts ?? []) {
    const key = `${f.repo}#${f.prNumber}`;
    if (f.privateScanStatuses) scanStatuses.set(key, f.privateScanStatuses);
    groupEvents(
      f.lifecycleEvents?.filter((w) => w.method === PR_COMPLETE_METHOD),
      () => key,
      (w) => ({
        field: "reviewState",
        method: w.method,
        newValue: null,
        at: w.at,
      }),
      prEvents,
    );
  }
  return {
    taskEvents,
    prEvents,
    scanStatuses,
    prRunFacts: runFactsByPr(facts),
  };
}

export function enrichmentsFromFacts(
  itemIds: Iterable<string>,
  facts: AdherenceFactsInput,
  command: AdherenceCommand,
): Map<string, RunEnrichment | undefined> {
  const tasks = new Map<string, AdherenceFactsInput["tasks"][number]>();
  for (const t of facts.tasks) if (!tasks.has(t.id)) tasks.set(t.id, t);
  const prs = new Map<string, AdherenceFactsInput["prs"][number]>();
  for (const p of facts.prs) {
    const key = `${p.repo}#${p.prNumber}`;
    if (!prs.has(key)) prs.set(key, p);
  }
  const checks = new Map<string, StoredCheck[]>();
  for (const c of facts.checks) {
    if (!c.taskId) continue;
    const list = checks.get(c.taskId) ?? [];
    list.push(c);
    checks.set(c.taskId, list);
  }
  const prFor = (repo: string, pr: number) => prs.get(`${repo}#${pr}`) ?? null;

  const out = new Map<string, RunEnrichment | undefined>();
  for (const itemId of itemIds) {
    if (command === "dev-task") {
      const task = tasks.get(itemId);
      out.set(
        itemId,
        task
          ? {
              task,
              checks: checks.get(itemId) ?? [],
              pr:
                task.repo && task.pr != null ? prFor(task.repo, task.pr) : null,
            }
          : undefined,
      );
      continue;
    }
    let ref = parsePrRef(itemId);
    if (!ref) {
      const t = tasks.get(itemId);
      if (t?.repo && t.pr != null) ref = { repo: t.repo, pr: t.pr };
    }
    out.set(
      itemId,
      ref
        ? {
            task: {
              repo: ref.repo,
              startedAt: null,
              pr: ref.pr,
              prCreatedAt: null,
            },
            checks: [],
            pr: prFor(ref.repo, ref.pr),
          }
        : undefined,
    );
  }
  return out;
}

export class AdherenceService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly steps: RequiredStep[] = REQUIRED_STEPS,
    private readonly fetchers: AdherenceFetchers = {},
  ) {}

  /**
   * Task-store enrichment for one task-bearing run. Any failure (or a 404
   * task) degrades to undefined so the report never fails on the join.
   */
  private enrich(
    itemId: string | null,
    cache: Map<string, Promise<RunEnrichment | undefined>>,
    command: AdherenceCommand,
    scope: AccountScope,
  ): Promise<RunEnrichment | undefined> {
    if (!itemId) return Promise.resolve(undefined);
    let pending = cache.get(itemId);
    if (!pending) {
      pending =
        command !== "dev-task"
          ? this.fetchPatchEnrichment(itemId, scope)
          : this.fetchEnrichment(itemId, scope);
      cache.set(itemId, pending);
    }
    return pending;
  }

  /**
   * Recorded gate outcome for one run; any failure or missing fetcher is
   * `unrecorded`. Memoised per target like enrichment.
   */
  private async gateOutcome(
    command: AdherenceCommand,
    itemId: string | null,
    enrichment: RunEnrichment | undefined,
    cache: Map<string, Promise<GateEventRow[] | null>>,
    scope: AccountScope,
  ): Promise<ReturnType<typeof latestGateOutcome>> {
    const events = await this.cachedGateEvents(
      command,
      itemId,
      enrichment,
      cache,
      scope,
    );
    return events ? latestGateOutcome(events) : { outcome: "unrecorded" };
  }

  /**
   * Gate-bearing events of the run's task (dev-task) or PR record (review),
   * memoised per target; null when there is nothing to read or the read
   * failed (also null for patch, which has no gate record).
   */
  private cachedGateEvents(
    command: AdherenceCommand,
    itemId: string | null,
    enrichment: RunEnrichment | undefined,
    cache: Map<string, Promise<GateEventRow[] | null>>,
    scope: AccountScope,
  ): Promise<GateEventRow[] | null> {
    const { getTaskEvents, getPrEvents } = this.fetchers;
    const target =
      command === "review"
        ? { kind: "pr", id: enrichment?.pr?.id, get: getPrEvents }
        : { kind: "task", id: itemId, get: getTaskEvents };
    if (usesClosingEvents(command) || !target.id || !target.get) {
      return Promise.resolve(null);
    }
    const key = `${target.kind}:${target.id}`;
    let pending = cache.get(key);
    if (!pending) {
      const get = target.get;
      const id = target.id;
      pending = (async () => {
        try {
          return await get(id, scope);
        } catch {
          return null;
        }
      })();
      cache.set(key, pending);
    }
    return pending;
  }

  /**
   * Record, on each skipped step of a scored run, where its stored reason
   * came from or, with none, whether the run was recorded (noReasonGiven).
   * Read-only: never changes a status, outcome or rate.
   */
  private async stampSkipReasons(
    run: RunAdherence,
    row: CronRunRow,
    input: {
      command: AdherenceCommand;
      enrichment: RunEnrichment | undefined;
      ids: string[];
      events: GateEventRow[];
      /** Runs whose closing message can explain a step; default `ids`. */
      closingIds?: (stepNumber: string) => string[];
      /** Keep the reason text on the step (bulk reads). */
      keepReasonText?: boolean;
    },
  ): Promise<void> {
    const { command, enrichment, ids, events, keepReasonText } = input;
    if (!run.steps.some((s) => s.status === "skipped")) return;
    const match = usesClosingEvents(command)
      ? null
      : matchGateEvent(events, {
          ids,
          startedAt: row.startedAt ?? null,
          completedAt: row.completedAt ?? null,
        });
    for (const step of run.steps) {
      if (step.status !== "skipped") continue;
      const closing = matchClosingEvent(
        events,
        input.closingIds?.(step.stepNumber) ?? ids,
      );
      const entry = skippedStepReason(
        {
          stepNumber: step.stepNumber,
          verification: command === "dev-task" && step.stepNumber === "8",
          dispatchTypes: dispatchTypesForStep(command, step.stepNumber),
          aliases: STEP_ID_ALIASES[command]?.[step.stepNumber],
          // Task-level. No `!shared` guard as on the per-item rows: report()
          // merges every run of an item into one row (mergeRunRows), so the
          // task's reason always belongs to that single merged run.
          docsSkipReason:
            command === "dev-task" && step.stepNumber === "8.5"
              ? enrichment?.task.docsSkipReason
              : undefined,
        },
        {
          checks: enrichment?.checks,
          gate: match,
          statedReasons: closing?.statedReasons,
          blockedReason: enrichment?.task.blockedReason,
          blockedReasonCode: enrichment?.task.blockedReasonCode,
        },
      );
      if (entry.source) step.reasonSource = entry.source;
      else if (entry.reason === REASON_NO_REASON_GIVEN) {
        step.noReasonGiven = true;
      }
      if (keepReasonText) step.reason = entry.reason;
    }
  }

  /** Configured review types for the run's agent; null on any failure. */
  private configuredReviewers(
    command: AdherenceCommand,
    agentId: string | null | undefined,
    cache: Map<string, Promise<string | null>>,
  ): Promise<string | null> {
    const get = this.fetchers.getReviewSubagentType;
    if (command !== "review" || !agentId || !get) return Promise.resolve(null);
    let pending = cache.get(agentId);
    if (!pending) {
      pending = get(agentId).catch(() => null);
      cache.set(agentId, pending);
    }
    return pending;
  }

  /** All recorded review passes of a review run's PR; [] on any failure. */
  private async reviewPasses(
    enrichment: RunEnrichment | undefined,
    scope: AccountScope,
    cache: Map<string, Promise<ReviewPassRecord[]>>,
  ): Promise<ReviewPassRecord[]> {
    const get = this.fetchers.getReviewPasses;
    const prId = enrichment?.pr?.id;
    if (!get || !prId) return [];
    let pending = cache.get(prId);
    if (!pending) {
      pending = get(prId, scope).catch(() => []);
      cache.set(prId, pending);
    }
    return pending;
  }

  /** Recorded review pass for a review run's PR; null on any failure/absence. */
  private async reviewPass(
    enrichment: RunEnrichment | undefined,
    scope: AccountScope,
    cache: Map<string, Promise<ReviewPassRecord[]>>,
  ): Promise<ReviewPassRecord | null> {
    return selectReviewPass(
      await this.reviewPasses(enrichment, scope, cache),
      enrichment?.pr?.reviewedCommitSha,
    );
  }

  /**
   * Proof stored outside skill usage for one run (see StoredProof). The scan
   * status is read from every pass of the PR record, for review runs only; bulk
   * mode takes it from the facts instead (`bulkScanStatuses`, defined only
   * there) and makes no per-run read. It is not dispatch-proven, so it can only
   * read ran, or unmeasured with a reason (which gives it a skipped-step row).
   */
  private async storedProof(
    command: AdherenceCommand,
    keys: ReviewPassKey[],
    events: GateEventRow[] | undefined,
    enrichment: RunEnrichment | undefined,
    scope: AccountScope,
    cache: Map<string, Promise<ReviewPassRecord[]>>,
    bulkScanStatuses: string[] | undefined,
    patch?: PatchRun[],
  ): Promise<StoredProof> {
    const stepsRan = storedStepsRan(command, keys, events);
    if (command === "patch") return { stepsRan, patch };
    if (command !== "review") return { stepsRan };
    if (bulkScanStatuses) {
      return { stepsRan, privateScanStatuses: bulkScanStatuses };
    }
    const passes = await this.reviewPasses(enrichment, scope, cache);
    return {
      stepsRan,
      privateScanStatuses: passes.map((p) => p.privateScanStatus),
    };
  }

  /** PR-record enrichment for a patch or review run; undefined on any failure. */
  private async fetchPatchEnrichment(
    itemId: string,
    scope: AccountScope,
  ): Promise<RunEnrichment | undefined> {
    const { getTask, getPrByNumber } = this.fetchers;
    if (!getPrByNumber) return undefined;
    try {
      let ref = parsePrRef(itemId);
      if (!ref && getTask) {
        const t = await getTask(itemId, scope);
        if (t?.repo && t.pr != null) ref = { repo: t.repo, pr: t.pr };
      }
      if (!ref) return undefined;
      const pr = await getPrByNumber(ref.repo, ref.pr, scope);
      return {
        task: {
          repo: ref.repo,
          startedAt: null,
          pr: ref.pr,
          prCreatedAt: null,
        },
        checks: [],
        pr,
      };
    } catch {
      return undefined;
    }
  }

  private async fetchEnrichment(
    itemId: string,
    scope: AccountScope,
  ): Promise<RunEnrichment | undefined> {
    const { getTask, getVerificationChecks, getPrByNumber } = this.fetchers;
    if (!getTask) return undefined;
    try {
      const task = await getTask(itemId, scope);
      if (!task) return undefined;
      const checks = getVerificationChecks
        ? await getVerificationChecks(itemId, scope)
        : [];
      const pr =
        getPrByNumber && task.repo && task.pr != null
          ? await getPrByNumber(task.repo, task.pr, scope)
          : null;
      return { task, checks, pr };
    } catch {
      return undefined;
    }
  }

  /**
   * Bulk enrichment: one getAdherenceFacts read for the window, mapped per
   * itemId. No task-bearing runs = no read; a missing fetcher or a failed
   * read leaves every run unenriched (its task-store steps unmeasured), like
   * a failed per-run read.
   */
  private async bulkEnrichments(
    rows: CronRunRow[],
    command: AdherenceCommand,
    from: string | undefined,
    scope: AccountScope,
    preread?: BulkFacts | null,
  ): Promise<
    BulkEvents & { enrichments: Map<string, RunEnrichment | undefined> }
  > {
    const none = {
      enrichments: new Map<string, RunEnrichment | undefined>(),
      ...bulkEventsFromFacts({ tasks: [], prs: [], checks: [] }),
    };
    const itemIds = new Set(rows.flatMap((r) => (r.itemId ? [r.itemId] : [])));
    if (itemIds.size === 0) return none;
    const read =
      preread !== undefined ? preread : await this.readFacts(from, scope);
    if (!read) return none;
    return {
      enrichments: enrichmentsFromFacts(itemIds, read.facts, command),
      ...bulkEventsFromFacts(read.facts),
    };
  }

  /**
   * One bulk getAdherenceFacts read for the window; null when there is no
   * fetcher or the read failed (every run is then unenriched, like a failed
   * per-run read).
   */
  async readFacts(
    from: string | undefined,
    scope: AccountScope,
  ): Promise<BulkFacts | null> {
    const get = this.fetchers.getAdherenceFacts;
    if (!get) return null;
    try {
      const facts = await get(from ? { since: from } : {}, scope);
      return { facts };
    } catch {
      return null;
    }
  }

  /**
   * One PR's run facts for the per-run reads, read the way the bulk reads get
   * them (GET /adherence-facts, narrowed to the PR); undefined on any failure.
   */
  private async prRunFacts(
    ref: string,
    scope: AccountScope,
  ): Promise<AdherenceFactPrRunFacts | undefined> {
    const get = this.fetchers.getAdherenceFacts;
    if (!get || !parsePrRef(ref)) return undefined;
    try {
      return runFactsByPr(await get({ prRefs: [ref] }, scope)).get(ref);
    } catch {
      return undefined;
    }
  }

  /**
   * Run `itemId` values an item id stands for: itself, plus `repo#N` when it
   * is a PR record id (review/patch runs are keyed by the PR ref). Account
   * scoped, so another account's PR record resolves to nothing.
   */
  private async candidateItemIds(
    itemId: string,
    scope: AccountScope,
  ): Promise<string[]> {
    const get = this.fetchers.getPrById;
    if (!get) return [itemId];
    try {
      const pr = await get(itemId, scope);
      return pr ? [itemId, `${pr.repo}#${pr.prNumber}`] : [itemId];
    } catch {
      return [itemId];
    }
  }

  /**
   * Gate and closing-message events of the run's task (dev-task) or PR record
   * (review, patch; patch has only closing-message ones).
   */
  private async gateEvents(
    command: AdherenceCommand,
    itemId: string | null,
    enrichment: RunEnrichment | undefined,
    scope: AccountScope,
  ): Promise<GateEventRow[]> {
    const { getTaskEvents, getPrEvents } = this.fetchers;
    const prEvents = command !== "dev-task";
    const id = prEvents ? enrichment?.pr?.id : itemId;
    const get = prEvents ? getPrEvents : getTaskEvents;
    if (!id || !get) return [];
    try {
      return await get(id, scope);
    } catch {
      return [];
    }
  }

  /**
   * Per-item rows, oldest first: one per run, plus the uncounted did-nothing
   * runs. Unlike the rates, which merge every run of an item, only runs
   * sharing a sessionId (a stalled run and its resume) merge here; every
   * other run keeps its own run id, start time, steps, gate match and
   * reasons, scored on its own skill usage. A step proven by the task or PR
   * record as a whole cannot be tied to one run, so on an item with several
   * rows it reads "unmeasured" rather than "skipped". A scored run whose gate
   * record is exempt is labelled "exempt" but keeps its steps; nothing here
   * feeds a rate. The caller supplies the enrichments, the scorer, the event
   * reader and the did-nothing runs. The one read made here is the enrichment
   * of a dev-task did-nothing run's item, so a bulk caller, which passes
   * facts-backed readers and no did-nothing runs, makes no per-item read.
   */
  private async buildItemRuns(input: {
    command: AdherenceCommand;
    steps: RequiredStep[];
    rawRows: CronRunRow[];
    enrichments: Map<string, RunEnrichment | undefined>;
    score: (
      row: CronRunRow,
      enrichment: RunEnrichment | undefined,
      /** The raw rows merged into `row`. */
      group: CronRunRow[],
      /** The item's gate events (review scoring). */
      events: GateEventRow[],
    ) => Promise<RunAdherence>;
    /** A row's gate and closing-message events; memoised per item here. */
    readEvents: (
      row: CronRunRow,
      enrichment: RunEnrichment | undefined,
    ) => Promise<GateEventRow[]>;
    skippedRows: {
      id: string;
      itemId: string | null;
      startedAt: Date | null;
      skipReason: string | null;
    }[];
    scope: AccountScope;
  }): Promise<ItemRunRow[]> {
    const { command, steps, rawRows, enrichments, scope } = input;
    const titles = new Map(steps.map((s) => [s.stepNumber, s.title]));
    const groups = groupRunRows(rawRows, sessionKey);
    const rows = groups.map(mergeRunGroup);
    const rowsPerItem = new Map<string, number>();
    for (const r of rows) {
      if (r.itemId)
        rowsPerItem.set(r.itemId, (rowsPerItem.get(r.itemId) ?? 0) + 1);
    }
    const wholeItemSteps = itemProofSteps(command, steps);
    // dev-task: rows after an earlier row of the same item holding a run that
    // never completed (lost or cut off), even if its session later completed.
    const afterUnfinished = rows.map(
      (r, i) =>
        command === "dev-task" &&
        r.itemId != null &&
        groups
          .slice(0, i)
          .some((g) =>
            g.some((p) => p.itemId === r.itemId && p.completedAt === null),
          ),
    );
    // Gate events per item, fetched with bounded concurrency: the all-runs
    // read (allItemRuns) covers the whole window.
    const eventCache = new Map<string, Promise<GateEventRow[]>>();
    const events: GateEventRow[][] = new Array(rows.length);
    const runs: RunAdherence[] = new Array(rows.length);
    let next = 0;
    const worker = async () => {
      while (next < rows.length) {
        const i = next++;
        const itemId = rows[i].itemId;
        const enrichment = itemId ? enrichments.get(itemId) : undefined;
        if (!itemId) {
          events[i] = await input.readEvents(rows[i], enrichment);
        } else {
          let pending = eventCache.get(itemId);
          if (!pending) {
            pending = input.readEvents(rows[i], enrichment);
            eventCache.set(itemId, pending);
          }
          events[i] = await pending;
        }
        runs[i] = await input.score(rows[i], enrichment, groups[i], events[i]);
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(ENRICHMENT_CONCURRENCY, rows.length) },
        worker,
      ),
    );
    const out: { at: number; row: ItemRunRow }[] = [];
    for (let i = 0; i < rows.length; i++) {
      const itemId = rows[i].itemId;
      const mine = groups[i];
      const first = mine[0]?.startedAt ?? null;
      const last = mine[mine.length - 1]?.completedAt ?? null;
      const enrichment = itemId ? enrichments.get(itemId) : undefined;
      const ids = mine.map((r) => r.id);
      const match = usesClosingEvents(command)
        ? null
        : matchGateEvent(events[i], {
            ids,
            startedAt: first,
            completedAt: last,
          });
      const closing = matchClosingEvent(events[i], ids);
      const task = enrichment?.task;
      const exempt = match?.outcome === "exempt";
      const ref = itemId ? parsePrRef(itemId) : null;
      const prNumber = enrichment?.task.pr ?? ref?.pr ?? null;
      const shared = itemId != null && (rowsPerItem.get(itemId) ?? 0) > 1;
      out.push({
        at: first?.getTime() ?? 0,
        row: {
          runId: runs[i].runId,
          command,
          startedAt: first ? first.toISOString() : null,
          pr:
            prNumber != null
              ? {
                  repo: enrichment?.task.repo ?? ref?.repo ?? null,
                  number: prNumber,
                }
              : null,
          state: exempt ? "exempt" : "counted",
          steps: runs[i].steps.map((r) => {
            const dispatchProven = isDispatchProvenStep(
              steps,
              r.stepNumber,
              command,
            );
            // A later dev-task run of an item whose earlier run never
            // completed: its missing dispatch may belong to that run.
            const afterCut = afterUnfinished[i] && dispatchProven;
            const s =
              (shared && wholeItemSteps.has(r.stepNumber)) ||
              (afterCut && r.status === "skipped")
                ? { ...r, status: "unmeasured" as const }
                : r;
            const reasonCtx = (): [StepReasonInput, StoredReasonContext] => [
              {
                stepNumber: s.stepNumber,
                verification: command === "dev-task" && s.stepNumber === "8",
                dispatchTypes: dispatchTypesForStep(command, s.stepNumber),
                aliases: STEP_ID_ALIASES[command]?.[s.stepNumber],
                // Task-level, so only for an item with a single run.
                docsSkipReason:
                  command === "dev-task" && s.stepNumber === "8.5" && !shared
                    ? task?.docsSkipReason
                    : undefined,
              },
              {
                checks: enrichment?.checks,
                gate: match,
                statedReasons: closing?.statedReasons,
                blockedReason: enrichment?.task.blockedReason,
                blockedReasonCode: enrichment?.task.blockedReasonCode,
              },
            ];
            let reason: ReturnType<typeof reasonFields> | undefined;
            // An unmeasured step takes the run's stated line over any reason
            // the scoring gives it, and no other stored reason.
            const stated =
              s.status === "unmeasured"
                ? statedStepReason(...reasonCtx())
                : undefined;
            if (s.status === "skipped") {
              reason = reasonFields(skippedStepReason(...reasonCtx()));
            } else if (stated) {
              reason = reasonFields(stated);
            } else if (s.status === "unmeasured" && r.reason) {
              // Set by the scoring itself (review 10.4).
              reason = reasonFields({ reason: r.reason });
            } else if (s.status === "unmeasured" && dispatchProven) {
              if (runs[i].lostRecord) {
                reason = reasonFields({ reason: REASON_LOST_RECORD });
              } else if (command === "review") {
                reason = reasonFields({ reason: REASON_REVIEWER_LIST_UNKNOWN });
              }
            }
            return {
              stepNumber: s.stepNumber,
              title: titles.get(s.stepNumber) ?? "",
              status: s.status,
              ...(steps.find((x) => x.stepNumber === s.stepNumber)
                ?.proofKind === "selfReported"
                ? { proofKind: "selfReported" as const }
                : {}),
              ...(reason ?? {}),
            };
          }),
          ...(exempt ? reasonFields(exemptRunReason(match?.reason)) : {}),
          ...(match ? { gateMatch: match.by } : {}),
          closingMessage: closing?.message ?? REASON_NOT_RECORDED,
          ...(command === "dev-task"
            ? {
                docsSkipReason: task?.docsSkipReason || REASON_NOT_RECORDED,
                specComplianceResult: task?.specComplianceResult?.length
                  ? task.specComplianceResult
                  : REASON_NOT_RECORDED,
                ciGateResult: task?.ciGateResult || REASON_NOT_RECORDED,
              }
            : {}),
        },
      });
    }
    const lastSkips = new Map<string, string | null>();
    for (const s of input.skippedRows) {
      const ref = s.itemId ? parsePrRef(s.itemId) : null;
      let lastSkip: string | null = null;
      if (s.itemId && command === "dev-task") {
        if (!lastSkips.has(s.itemId)) {
          const e =
            enrichments.get(s.itemId) ??
            (await this.fetchEnrichment(s.itemId, scope));
          lastSkips.set(s.itemId, e?.task.lastSkipReason ?? null);
        }
        lastSkip = lastSkips.get(s.itemId) ?? null;
      }
      out.push({
        at: s.startedAt?.getTime() ?? 0,
        row: {
          runId: s.id,
          command,
          startedAt: s.startedAt ? s.startedAt.toISOString() : null,
          pr: ref ? { repo: ref.repo, number: ref.pr } : null,
          state: "did nothing",
          steps: [],
          ...reasonFields(didNothingReason(s.skipReason, lastSkip)),
        },
      });
    }
    return out.sort((a, b) => a.at - b.at).map((o) => o.row);
  }

  /**
   * Report over non-skipped runs of `command`'s phase cron (default
   * dev-task) with startedAt in [from, to). When `agentId` is given, only that
   * agent's runs are included; omitted is fleet-wide. For patch the steps come
   * from patch.json (the service's own `steps` are dev-task's). `options`
   * adds an account filter and bulk enrichment (AdherenceReportOptions);
   * omitted, the report is the detailed one, unchanged.
   */
  async report(
    from: string | undefined,
    to: string | undefined,
    agentId: string | undefined,
    command: AdherenceCommand | undefined,
    options: AdherenceReportOptions,
  ): Promise<AdherenceReport> {
    if (command !== undefined || !options.itemId) {
      return this.reportCommand(from, to, agentId, command, options);
    }
    // An item lookup with no `command` lists the item's runs of every
    // command; the report itself stays the default (dev-task) one.
    const report = await this.reportCommand(
      from,
      to,
      agentId,
      undefined,
      options,
    );
    const rest = await Promise.all(
      (["review", "patch"] as const).map((c) =>
        this.reportCommand(from, to, agentId, c, options),
      ),
    );
    const at = (r: ItemRunRow) => (r.startedAt ? Date.parse(r.startedAt) : 0);
    report.itemRuns = [report, ...rest]
      .flatMap((r) => r.itemRuns ?? [])
      .sort((a, b) => at(a) - at(b));
    return report;
  }

  private async reportCommand(
    from: string | undefined,
    to: string | undefined,
    agentId: string | undefined,
    commandArg: AdherenceCommand | undefined,
    options: AdherenceReportOptions,
  ): Promise<AdherenceReport> {
    const command = commandArg ?? "dev-task";
    const {
      scope,
      bulk = false,
      facts,
      skipCost = false,
      itemId,
      allItemRuns = false,
    } = options;
    const steps = COMMAND_STEPS[command] ?? this.steps;
    const itemIds = itemId
      ? await this.candidateItemIds(itemId, scope)
      : undefined;
    const startedAt: { gte?: Date; lt?: Date } = {};
    if (from) startedAt.gte = new Date(from);
    if (to) startedAt.lt = new Date(to);

    const accountId = scopeAccountId(scope);
    const where = (skipped: boolean) => ({
      skipped,
      phaseCron: { name: PHASE_CRON_NAME[command] },
      ...(agentId ? { agentId } : {}),
      ...(accountId ? { cron: { agent: { accountId } } } : {}),
      ...(itemIds ? { itemId: { in: itemIds } } : {}),
      ...(from || to ? { startedAt } : {}),
    });
    const rawRows = await this.prisma.agentCronRun.findMany({
      where: where(false),
      select: {
        id: true,
        agentId: true,
        itemId: true,
        sessionId: true,
        contextFingerprint: true,
        commandVariant: true,
        pluginVersion: true,
        startedAt: true,
        completedAt: true,
        turns: true,
        baselineContextTokens: true,
        skillUsage: {
          select: { kind: true, name: true, invocations: true, model: true },
        },
        ...(skipCost
          ? {}
          : {
              modelBreakdown: {
                select: {
                  inputTokens: true,
                  outputTokens: true,
                  cacheReadTokens: true,
                  cacheCreationTokens: true,
                  costUsd: true,
                },
              },
            }),
      },
      orderBy: { startedAt: "asc" },
    });
    const rows = mergeRunRows(rawRows);

    // Per-request memo: runs sharing an itemId share one set of lookups.
    const cache = new Map<string, Promise<RunEnrichment | undefined>>();
    const gateCache = new Map<string, Promise<GateEventRow[] | null>>();
    const reviewerCache = new Map<string, Promise<string | null>>();
    const passCache = new Map<string, Promise<ReviewPassRecord[]>>();
    const bulkRead = bulk
      ? await this.bulkEnrichments(rows, command, from, scope, facts)
      : undefined;
    const bulkFacts = bulkRead?.enrichments;
    const enrichments = new Map<string, RunEnrichment | undefined>();
    // Review: the rows of each item's passes, and its gate events.
    const passRows = new Map<string, CronRunRow[]>();
    for (const r of rawRows) {
      if (!r.itemId) continue;
      const list = passRows.get(r.itemId) ?? [];
      list.push(r);
      passRows.set(r.itemId, list);
    }
    const eventsCache = new Map<string, Promise<GateEventRow[]>>();
    const reviewContext = async (
      row: CronRunRow,
      enrichment: RunEnrichment | undefined,
    ) => {
      if (command !== "review") return undefined;
      const group = row.itemId ? (passRows.get(row.itemId) ?? [row]) : [row];
      let events: GateEventRow[] = [];
      if (row.itemId && bulkRead) {
        events =
          bulkRead.prEvents.get(prEventKey(row.itemId, enrichment)) ?? [];
      } else if (row.itemId && enrichment?.pr?.id) {
        const key = enrichment.pr.id;
        let pending = eventsCache.get(key);
        if (!pending) {
          pending = this.gateEvents(command, row.itemId, enrichment, scope);
          eventsCache.set(key, pending);
        }
        events = await pending;
      }
      return { passes: reviewPassKeys(group), events };
    };
    // Patch: the runs of `group`, one per session as on the per-item rows, each
    // with its own windows, stated lines and dispatches, plus the PR's run
    // facts. Ordered by latest recorded row, so the last one is the latest run.
    const runFactsCache = new Map<
      string,
      Promise<AdherenceFactPrRunFacts | undefined>
    >();
    const patchRuns = async (
      itemId: string | null,
      enrichment: RunEnrichment | undefined,
      group: CronRunRow[],
      events: GateEventRow[],
    ): Promise<PatchRun[] | undefined> => {
      if (command !== "patch" || !itemId) return undefined;
      const ref = prEventKey(itemId, enrichment);
      let pending = runFactsCache.get(ref);
      if (!pending) {
        pending = bulkRead
          ? Promise.resolve(bulkRead.prRunFacts.get(ref))
          : this.prRunFacts(ref, scope);
        runFactsCache.set(ref, pending);
      }
      const facts = await pending;
      const latest = (rows: CronRunRow[]) =>
        Math.max(
          ...rows.map((r) => (hasLostRecord(r) ? -1 : group.indexOf(r))),
        );
      return groupRunRows(group, sessionKey)
        .sort((a, b) => latest(a) - latest(b))
        .map((rows) => {
          const merged = mergeRunGroup(rows);
          return {
            ids: rows.map((r) => r.id),
            stepsRan: storedStepsRan(
              command,
              statedStepKeys(command, rows),
              events,
            ),
            // Lost rows are ignored, as in the rest of patch scoring.
            windows: patchRunWindows(
              rows.filter((r) => !hasLostRecord(r)),
              passRows.get(itemId) ?? group,
            ),
            facts,
            dispatches: agentDispatches(merged.skillUsage),
            cutOff: merged.cutOff ?? false,
          };
        });
    };
    /** Bulk mode: the item's scan statuses from the facts; else undefined. */
    const bulkScanStatuses = (
      itemId: string | null,
      enrichment: RunEnrichment | undefined,
    ): string[] | undefined => {
      if (!bulkRead) return undefined;
      if (!itemId) return [];
      return bulkRead.scanStatuses.get(prEventKey(itemId, enrichment)) ?? [];
    };
    // Events that carry a run's stated reasons: bulk from the window read;
    // otherwise the item's own events, memoised per item.
    const skipEventCache = new Map<string, Promise<GateEventRow[]>>();
    const skipEvents = async (
      row: CronRunRow,
      enrichment: RunEnrichment | undefined,
    ): Promise<GateEventRow[]> => {
      if (!row.itemId) return [];
      if (bulkRead) {
        return command === "dev-task"
          ? (bulkRead.taskEvents.get(row.itemId) ?? [])
          : (bulkRead.prEvents.get(prEventKey(row.itemId, enrichment)) ?? []);
      }
      if (!usesClosingEvents(command)) {
        return (
          (await this.cachedGateEvents(
            command,
            row.itemId,
            enrichment,
            gateCache,
            scope,
          )) ?? []
        );
      }
      let pending = skipEventCache.get(row.itemId);
      if (!pending) {
        pending = this.gateEvents(command, row.itemId, enrichment, scope);
        skipEventCache.set(row.itemId, pending);
      }
      return pending;
    };
    const runs: RunAdherence[] = new Array(rows.length);
    let next = 0;
    const worker = async () => {
      while (next < rows.length) {
        const i = next++;
        const row = rows[i];
        const enrichment = bulkFacts
          ? row.itemId
            ? bulkFacts.get(row.itemId)
            : undefined
          : await this.enrich(row.itemId, cache, command, scope);
        if (row.itemId) enrichments.set(row.itemId, enrichment);
        const configured = await this.configuredReviewers(
          command,
          row.agentId,
          reviewerCache,
        );
        const rc = await reviewContext(row, enrichment);
        // Stored proof (selfReported steps, review 10.4). Review is scored per
        // pass against its PR events; the other commands read the merged run
        // against the events that carry its stated lines.
        const group = row.itemId ? (passRows.get(row.itemId) ?? [row]) : [row];
        let proof: StoredProof | undefined;
        if (rc || row.itemId) {
          const keys = rc?.passes ?? statedStepKeys(command, group);
          const events = rc?.events ?? (await skipEvents(row, enrichment));
          proof = await this.storedProof(
            command,
            keys,
            events,
            enrichment,
            scope,
            passCache,
            bulkScanStatuses(row.itemId, enrichment),
            await patchRuns(row.itemId, enrichment, group, events),
          );
        }
        runs[i] = buildRunAdherence(
          steps,
          row,
          row.skillUsage,
          enrichment,
          command,
          configured,
          rc,
          proof,
        );
        await this.stampSkipReasons(runs[i], row, {
          command,
          enrichment,
          ids: (row.itemId ? passRows.get(row.itemId) : undefined)?.map(
            (r) => r.id,
          ) ?? [row.id],
          events: runs[i].steps.some((s) => s.status === "skipped")
            ? await skipEvents(row, enrichment)
            : [],
          closingIds: proof?.patch
            ? (n) => patchSkipRunIds(steps, proof?.patch ?? [], n)
            : undefined,
          keepReasonText: bulk,
        });
        // Bulk mode stops at step scoring: the gate and posted-review reads
        // are per run, so they are skipped and their sections omitted.
        if (bulk) {
          // The trend read buckets by day/week and filters by repo.
          runs[i].startedAt = row.startedAt?.toISOString() ?? null;
          runs[i].repo =
            enrichment?.task.repo ??
            (row.itemId ? parsePrRef(row.itemId)?.repo : undefined) ??
            null;
          // The period comparison splits by plugin version.
          runs[i].pluginVersion = row.pluginVersion ?? null;
          continue;
        }
        if (command === "review") {
          runs[i].postedComment = scorePostedComment({
            reviewerTypes: requiredReviewerTypes(configured),
            usage: row.skillUsage,
            pass: await this.reviewPass(enrichment, scope, passCache),
          });
        }
        if (!usesClosingEvents(command) && row.itemId) {
          const gate = await this.gateOutcome(
            command,
            row.itemId,
            enrichment,
            gateCache,
            scope,
          );
          runs[i].gate = gate.outcome;
          if (gate.phase) runs[i].gatePhase = gate.phase;
          runs[i].verifierRan = findingVerifierRan(row.skillUsage);
          runs[i].reviewerDispatches = reviewerDispatchCount(row.skillUsage);
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(ENRICHMENT_CONCURRENCY, rows.length) },
        worker,
      ),
    );
    const report = buildReport(steps, runs, enrichments, command, rawRows);
    if (itemIds || allItemRuns) {
      report.itemRuns = await this.buildItemRuns({
        command,
        steps,
        rawRows,
        enrichments,
        score: async (row, enrichment, group, events) =>
          buildRunAdherence(
            steps,
            row,
            row.skillUsage,
            enrichment,
            command,
            await this.configuredReviewers(command, row.agentId, reviewerCache),
            command === "review"
              ? {
                  passes: reviewPassKeys(group),
                  events,
                  otherPasses: reviewPassKeys(
                    (passRows.get(row.itemId ?? "") ?? []).filter(
                      (r) => !group.includes(r),
                    ),
                  ),
                }
              : undefined,
            await this.storedProof(
              command,
              command === "review"
                ? reviewPassKeys(group)
                : statedStepKeys(command, group),
              events,
              enrichment,
              scope,
              passCache,
              bulkScanStatuses(row.itemId, enrichment),
              await patchRuns(row.itemId, enrichment, group, events),
            ),
          ),
        readEvents: bulk
          ? skipEvents
          : (row, enrichment) =>
              this.gateEvents(command, row.itemId, enrichment, scope),
        // Did-nothing runs: a separate, uncounted read; never reaches
        // buildReport. Bulk mode leaves them out: they have no steps, and
        // their reason takes a per-item task read.
        skippedRows: bulk
          ? []
          : await this.prisma.agentCronRun.findMany({
              where: where(true),
              select: {
                id: true,
                itemId: true,
                startedAt: true,
                skipReason: true,
              },
              orderBy: { startedAt: "asc" },
            }),
        scope,
      });
    }
    if (!bulk) return report;
    const { gate: _gate, postedComments: _posted, ...stepsOnly } = report;
    return stepsOnly;
  }
}

// ─── Summarised, account-scoped report (metrics-quality-tab 4.5) ─────────────

/** One required step's counts across the judged runs of a command. */
export interface AdherenceSummaryStep extends SkippedReasonCounts {
  stepNumber: string;
  title: string;
  proofKind: ProofKind;
  followed: number;
  skipped: number;
  unmeasured: number;
}

export interface AdherenceCommandSummary {
  command: AdherenceCommand;
  /** Task-bearing runs judged in the window. */
  runs: number;
  /** Runs that followed every measured, mandatory step. */
  adherentRuns: number;
  /** Task-bearing runs not judged: a run's record was lost or cut off. */
  notJudgedRuns: number;
  steps: AdherenceSummaryStep[];
  /** Set only when the window's task-store facts hit their page cap. */
  truncated?: true;
}

export interface AdherenceSummary {
  from: string | null;
  to: string | null;
  /** The account the summary covers; null = every account. */
  accountId: string | null;
  commands: AdherenceCommandSummary[];
  truncated?: true;
}

/** Commands in the order the summary lists them. */
const SUMMARY_COMMANDS: readonly AdherenceCommand[] = [
  "dev-task",
  "review",
  "patch",
];

/**
 * Collapse one command's (bulk) report to counts: no per-run rows survive.
 * Silent ticks are not judged. A step a run has no result for counts as
 * unmeasured.
 */
export function buildAdherenceSummary(
  command: AdherenceCommand,
  report: Pick<AdherenceReport, "runs" | "overall" | "truncated">,
): AdherenceCommandSummary {
  const judged = report.runs.filter((r) => r.taskBearing);
  return {
    command,
    runs: report.overall.runs,
    adherentRuns: report.overall.adherentRuns,
    notJudgedRuns: judged.filter((r) => r.notJudged).length,
    steps: countSummarySteps(command, judged),
    ...(report.truncated ? { truncated: true as const } : {}),
  };
}

/** Per-step followed/skipped/unmeasured over task-bearing runs. */
function countSummarySteps(
  command: AdherenceCommand,
  judged: RunAdherence[],
): AdherenceSummaryStep[] {
  const steps = COMMAND_STEPS[command] ?? REQUIRED_STEPS;
  return steps.map((step) => {
    let followed = 0;
    let skipped = 0;
    for (const run of judged) {
      const status = run.steps.find(
        (s) => s.stepNumber === step.stepNumber,
      )?.status;
      if (status === "ran") followed++;
      else if (status === "skipped") skipped++;
    }
    return {
      stepNumber: step.stepNumber,
      title: step.title,
      proofKind: step.proofKind,
      followed,
      skipped,
      ...countSkippedReasons(judged, step.stepNumber),
      unmeasured: judged.length - followed - skipped,
    };
  });
}

/**
 * The summary for a window: each command read in bulk (a bounded number of
 * task-store requests, whatever the run count), scoped to `accountId` when
 * given, then reduced to counts.
 */
export async function adherenceSummary(
  service: Pick<AdherenceService, "report"> &
    Partial<Pick<AdherenceService, "readFacts">>,
  window: { from?: string; to?: string; scope: AccountScope },
): Promise<AdherenceSummary> {
  const { from, to, scope } = window;
  // The three commands read the same window of task-store facts: read once.
  const facts = service.readFacts
    ? await service.readFacts(from, scope)
    : undefined;
  const commands = await Promise.all(
    SUMMARY_COMMANDS.map(async (command) =>
      buildAdherenceSummary(
        command,
        await service.report(from, to, undefined, command, {
          scope,
          bulk: true,
          skipCost: true,
          ...(facts !== undefined ? { facts } : {}),
        }),
      ),
    ),
  );
  return {
    from: from ?? null,
    to: to ?? null,
    accountId: scopeAccountId(scope) ?? null,
    commands,
    ...(commands.some((c) => c.truncated) ? { truncated: true as const } : {}),
  };
}

// ─── Adherence trend (readonly-mcp-server 6.1) ───────────────────────────────

export type TrendBucket = "day" | "week";

/** One time bucket of one command: the summary counts plus a rate. */
export interface AdherenceTrendBucket {
  /** UTC start date (YYYY-MM-DD); weeks start on Monday (ISO). */
  bucketStart: string;
  runs: number;
  adherentRuns: number;
  notJudgedRuns: number;
  /** adherentRuns / runs; null when no run was judged. */
  rate: number | null;
  steps: AdherenceSummaryStep[];
}

export interface AdherenceTrendCommand {
  command: AdherenceCommand;
  buckets: AdherenceTrendBucket[];
  truncated?: true;
}

export interface AdherenceTrend {
  from: string | null;
  to: string | null;
  accountId: string | null;
  bucket: TrendBucket;
  repo: string | null;
  agent: string | null;
  commands: AdherenceTrendCommand[];
  truncated?: true;
}

/** UTC start date of the day or ISO week (Monday) containing `at`. */
export function trendBucketStart(at: Date, bucket: TrendBucket): string {
  const d = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()),
  );
  if (bucket === "week") {
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  }
  return d.toISOString().slice(0, 10);
}

/**
 * Bucket one command's (bulk) report by run start: per bucket the same counts
 * as the summary. Runs with no known start are left out; `repo` keeps only
 * runs of that repo. Buckets are ascending and only those with runs appear.
 */
export function buildAdherenceTrend(
  command: AdherenceCommand,
  report: Pick<AdherenceReport, "runs" | "truncated">,
  opts: { bucket?: TrendBucket; repo?: string } = {},
): AdherenceTrendCommand {
  const { bucket = "week", repo } = opts;
  const groups = new Map<string, RunAdherence[]>();
  for (const run of report.runs) {
    if (!run.taskBearing || !run.startedAt) continue;
    if (repo && run.repo !== repo) continue;
    const key = trendBucketStart(new Date(run.startedAt), bucket);
    const list = groups.get(key) ?? [];
    list.push(run);
    groups.set(key, list);
  }
  return {
    command,
    buckets: [...groups.keys()].sort().map((bucketStart) => {
      const judged = groups.get(bucketStart) as RunAdherence[];
      const counted = judged.filter((r) => !r.notJudged);
      const adherentRuns = counted.filter((r) => r.adherent).length;
      return {
        bucketStart,
        runs: counted.length,
        adherentRuns,
        notJudgedRuns: judged.length - counted.length,
        rate: counted.length === 0 ? null : adherentRuns / counted.length,
        steps: countSummarySteps(command, judged),
      };
    }),
    ...(report.truncated ? { truncated: true as const } : {}),
  };
}

/**
 * The trend for a window: each requested command (default all three) read in
 * bulk, scoped to `accountId` and `agent`, filtered by `repo`, then bucketed.
 */
export async function adherenceTrend(
  service: Pick<AdherenceService, "report"> &
    Partial<Pick<AdherenceService, "readFacts">>,
  window: {
    from?: string;
    to?: string;
    scope: AccountScope;
    bucket?: TrendBucket;
    repo?: string;
    command?: AdherenceCommand;
    agent?: string;
  },
): Promise<AdherenceTrend> {
  const { from, to, scope, repo, agent, command } = window;
  const bucket = window.bucket ?? "week";
  const facts = service.readFacts
    ? await service.readFacts(from, scope)
    : undefined;
  const commands = await Promise.all(
    (command ? [command] : SUMMARY_COMMANDS).map(async (c) =>
      buildAdherenceTrend(
        c,
        await service.report(from, to, agent, c, {
          scope,
          bulk: true,
          skipCost: true,
          ...(facts !== undefined ? { facts } : {}),
        }),
        { bucket, repo },
      ),
    ),
  );
  return {
    from: from ?? null,
    to: to ?? null,
    accountId: scopeAccountId(scope) ?? null,
    bucket,
    repo: repo ?? null,
    agent: agent ?? null,
    commands,
    ...(commands.some((c) => c.truncated) ? { truncated: true as const } : {}),
  };
}

// ─── Adherence period comparison (readonly-mcp-server 6.2) ───────────────────

/** Runs each period needs before the comparison reports steps and splits. */
export const COMPARE_MIN_RUNS_DEFAULT = 20;
/** Example runs listed per worsened step. */
const COMPARE_EXAMPLE_RUNS = 10;

export interface ComparePeriod {
  from: string;
  to: string;
}

/**
 * The two periods to compare. The baseline defaults to the period of the same
 * length that ends where the current one starts. Throws when a period does
 * not end after it starts.
 */
export function comparePeriods(
  current: ComparePeriod,
  baseline?: Partial<ComparePeriod>,
): { current: ComparePeriod; baseline: ComparePeriod } {
  const start = new Date(current.from).getTime();
  const end = new Date(current.to).getTime();
  if (!(end > start)) throw new Error("`to` must be after `from`");
  const iso = (ms: number) => new Date(ms).toISOString();
  const base = {
    from: baseline?.from ?? iso(start - (end - start)),
    to: baseline?.to ?? iso(start),
  };
  if (!(new Date(base.to).getTime() > new Date(base.from).getTime())) {
    throw new Error("`baselineTo` must be after `baselineFrom`");
  }
  return {
    current: { from: iso(start), to: iso(end) },
    baseline: base,
  };
}

/** Rate and run counts of one period. */
export interface AdherenceComparePeriod {
  from: string;
  to: string;
  runs: number;
  adherentRuns: number;
  notJudgedRuns: number;
  /** adherentRuns / runs; null when runs is 0. */
  rate: number | null;
}

/** One step's skipped results in one period. */
export interface AdherenceCompareStepPeriod {
  skipped: number;
  /** Skipped share of measured results: skipped / (followed + skipped). */
  share: number | null;
}

export interface AdherenceCompareReasonGroup {
  source: ReasonSource;
  count: number;
  /** The reason texts of this source, most common first. */
  reasons: { reason: string; count: number }[];
}

export interface AdherenceCompareExample {
  runId: string;
  itemId: string | null;
  repo: string | null;
  agentId: string | null;
  startedAt: string | null;
  /** The stored reason text ("no reason given" / "not recorded" when none). */
  reason: string | null;
  reasonSource: ReasonSource | null;
}

/** Recorded reasons of a worsened step, over its current-period skips. */
export interface AdherenceCompareReasons {
  bySource: AdherenceCompareReasonGroup[];
  /** Skips with no reason given / not recorded. */
  noReason: number;
  /** `noReason` runs with a gate record or closing-message event. */
  noReasonGiven: number;
  /** `noReason` runs with neither; with `noReasonGiven` = `noReason`. */
  notRecorded: number;
  /** noReason / skipped; null when nothing was skipped. */
  noReasonShare: number | null;
  /** Up to ten current-period runs that skipped the step, latest first. */
  examples: AdherenceCompareExample[];
}

export interface AdherenceCompareStep {
  stepNumber: string;
  title: string;
  proofKind: ProofKind;
  current: AdherenceCompareStepPeriod;
  baseline: AdherenceCompareStepPeriod;
  /** current.share - baseline.share; null when either share is null. */
  shareChange: number | null;
  /** Change in skipped count per run (current - baseline); orders the steps. */
  contribution: number;
  /** Worsened steps only (contribution > 0). */
  reasons?: AdherenceCompareReasons;
}

export interface AdherenceCompareSplitCounts {
  runs: number;
  adherentRuns: number;
  rate: number | null;
}

export interface AdherenceCompareSplitRow {
  key: string;
  current: AdherenceCompareSplitCounts;
  baseline: AdherenceCompareSplitCounts;
  /** current.rate - baseline.rate; null when either rate is null. */
  rateChange: number | null;
}

/** Splits over runs where the value is recorded; largest drop first. */
export interface AdherenceCompareSplits {
  byRepo: AdherenceCompareSplitRow[];
  byAgent: AdherenceCompareSplitRow[];
  byCommandVariant: AdherenceCompareSplitRow[];
  byPluginVersion: AdherenceCompareSplitRow[];
}

export interface AdherenceCompare {
  command: AdherenceCommand;
  accountId: string | null;
  repo: string | null;
  agent: string | null;
  minRuns: number;
  /** False when either period has fewer than `minRuns` runs. */
  enoughData: boolean;
  current: AdherenceComparePeriod;
  baseline: AdherenceComparePeriod;
  change: {
    /** current.rate - baseline.rate; null when either rate is null. */
    rate: number | null;
    runs: number;
  };
  /** Only when enoughData: every required step, by contribution. */
  steps?: AdherenceCompareStep[];
  /** Only when enoughData. */
  splits?: AdherenceCompareSplits;
  truncated?: true;
}

const diffOrNull = (a: number | null, b: number | null) =>
  a === null || b === null ? null : a - b;

/** Rate counts over task-bearing runs (not-judged runs left out). */
function periodCounts(judged: RunAdherence[]) {
  const counted = judged.filter((r) => !r.notJudged);
  const adherentRuns = counted.filter((r) => r.adherent).length;
  return {
    runs: counted.length,
    adherentRuns,
    notJudgedRuns: judged.length - counted.length,
    rate: counted.length === 0 ? null : adherentRuns / counted.length,
  };
}

function compareSplit(
  current: RunAdherence[],
  baseline: RunAdherence[],
  keyOf: (r: RunAdherence) => string | null | undefined,
): AdherenceCompareSplitRow[] {
  const group = (runs: RunAdherence[]) => {
    const out = new Map<string, RunAdherence[]>();
    for (const r of runs) {
      const k = keyOf(r);
      if (k == null) continue;
      out.set(k, [...(out.get(k) ?? []), r]);
    }
    return out;
  };
  const cur = group(current);
  const base = group(baseline);
  const counts = (rs: RunAdherence[] | undefined) => {
    const { runs, adherentRuns, rate } = periodCounts(rs ?? []);
    return { runs, adherentRuns, rate };
  };
  return [...new Set([...cur.keys(), ...base.keys()])]
    .map((key) => {
      const c = counts(cur.get(key));
      const b = counts(base.get(key));
      return {
        key,
        current: c,
        baseline: b,
        rateChange: diffOrNull(c.rate, b.rate),
      };
    })
    .sort(
      (x, y) =>
        (x.rateChange ?? Number.POSITIVE_INFINITY) -
          (y.rateChange ?? Number.POSITIVE_INFINITY) ||
        y.current.runs - x.current.runs ||
        x.key.localeCompare(y.key),
    );
}

/** Reasons of one step's current-period skips, grouped by source. */
function compareReasons(
  judged: RunAdherence[],
  stepNumber: string,
): AdherenceCompareReasons {
  const skips: { run: RunAdherence; step: RunStepResult }[] = [];
  for (const run of judged) {
    const step = run.steps.find((s) => s.stepNumber === stepNumber);
    if (step?.status === "skipped") skips.push({ run, step });
  }
  const groups = new Map<ReasonSource, Map<string, number>>();
  let noReason = 0;
  let noReasonGiven = 0;
  for (const { step } of skips) {
    if (!step.reasonSource) {
      noReason++;
      if (step.noReasonGiven) noReasonGiven++;
      continue;
    }
    const texts = groups.get(step.reasonSource) ?? new Map<string, number>();
    const text = step.reason ?? REASON_NOT_RECORDED;
    texts.set(text, (texts.get(text) ?? 0) + 1);
    groups.set(step.reasonSource, texts);
  }
  const byCount = <T extends { count: number }>(a: T, b: T) =>
    b.count - a.count;
  const bySource = [...groups]
    .map(([source, texts]) => ({
      source,
      count: [...texts.values()].reduce((n, x) => n + x, 0),
      reasons: [...texts]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => byCount(a, b) || a.reason.localeCompare(b.reason)),
    }))
    .sort((a, b) => byCount(a, b) || a.source.localeCompare(b.source));
  // Latest first; runs with no start go last. Stable for equal starts.
  const examples = [...skips]
    .sort((a, b) =>
      (b.run.startedAt ?? "").localeCompare(a.run.startedAt ?? ""),
    )
    .slice(0, COMPARE_EXAMPLE_RUNS)
    .map(({ run, step }) => ({
      runId: run.runId,
      itemId: run.itemId ?? null,
      repo: run.repo ?? null,
      agentId: run.agentId ?? null,
      startedAt: run.startedAt ?? null,
      reason: step.reason ?? null,
      reasonSource: step.reasonSource ?? null,
    }));
  return {
    bySource,
    noReason,
    noReasonGiven,
    notRecorded: noReason - noReasonGiven,
    noReasonShare: skips.length === 0 ? null : noReason / skips.length,
    examples,
  };
}

/**
 * Compare one command's (bulk) reports for two periods: rate and run counts
 * with their change; when both periods have at least `minRuns` runs, every
 * required step ordered by contribution (change in skipped count per run,
 * largest first) with reasons for worsened steps, and splits by repo, agent,
 * command variant and plugin version. `repo` keeps only runs of that repo.
 */
export function buildAdherenceCompare(
  command: AdherenceCommand,
  current: Pick<AdherenceReport, "runs" | "truncated">,
  baseline: Pick<AdherenceReport, "runs" | "truncated">,
  opts: {
    periods: { current: ComparePeriod; baseline: ComparePeriod };
    repo?: string;
    minRuns?: number;
    scope: AccountScope;
    agent?: string;
  },
): AdherenceCompare {
  const { periods, repo } = opts;
  const minRuns = opts.minRuns ?? COMPARE_MIN_RUNS_DEFAULT;
  const judge = (r: Pick<AdherenceReport, "runs">) =>
    r.runs.filter((x) => x.taskBearing && (!repo || x.repo === repo));
  const cur = judge(current);
  const base = judge(baseline);
  const curCounts = { ...periods.current, ...periodCounts(cur) };
  const baseCounts = { ...periods.baseline, ...periodCounts(base) };
  const enoughData = curCounts.runs >= minRuns && baseCounts.runs >= minRuns;
  const out: AdherenceCompare = {
    command,
    accountId: scopeAccountId(opts.scope) ?? null,
    repo: repo ?? null,
    agent: opts.agent ?? null,
    minRuns,
    enoughData,
    current: curCounts,
    baseline: baseCounts,
    change: {
      rate: diffOrNull(curCounts.rate, baseCounts.rate),
      runs: curCounts.runs - baseCounts.runs,
    },
    ...(current.truncated || baseline.truncated
      ? { truncated: true as const }
      : {}),
  };
  if (!enoughData) return out;

  const curSteps = countSummarySteps(command, cur);
  const baseSteps = countSummarySteps(command, base);
  const stepPeriod = (s: AdherenceSummaryStep) => ({
    skipped: s.skipped,
    share:
      s.followed + s.skipped === 0
        ? null
        : s.skipped / (s.followed + s.skipped),
  });
  const perRun = (n: number, runs: number) => (runs === 0 ? 0 : n / runs);
  const steps = curSteps.map((c, i) => {
    const b = baseSteps[i];
    const cp = stepPeriod(c);
    const bp = stepPeriod(b);
    const contribution =
      perRun(c.skipped, cur.length) - perRun(b.skipped, base.length);
    return {
      stepNumber: c.stepNumber,
      title: c.title,
      proofKind: c.proofKind,
      current: cp,
      baseline: bp,
      shareChange: diffOrNull(cp.share, bp.share),
      contribution,
      ...(contribution > 0
        ? { reasons: compareReasons(cur, c.stepNumber) }
        : {}),
    };
  });
  // Largest contribution first; ties keep the command's step order.
  out.steps = steps
    .map((s, i) => ({ s, i }))
    .sort((a, b) => b.s.contribution - a.s.contribution || a.i - b.i)
    .map(({ s }) => s);
  out.splits = {
    byRepo: compareSplit(cur, base, (r) => r.repo),
    byAgent: compareSplit(cur, base, (r) => r.agentId),
    byCommandVariant: compareSplit(cur, base, (r) => r.commandVariant),
    byPluginVersion: compareSplit(cur, base, (r) => r.pluginVersion),
  };
  return out;
}

/**
 * The comparison for one command (default dev-task): each period read in
 * bulk, scoped to `accountId` and `agent`, filtered by `repo`. The baseline
 * defaults to the period of the same length just before [from, to).
 */
export async function adherenceCompare(
  service: Pick<AdherenceService, "report"> &
    Partial<Pick<AdherenceService, "readFacts">>,
  window: {
    from: string;
    to: string;
    baselineFrom?: string;
    baselineTo?: string;
    scope: AccountScope;
    repo?: string;
    command?: AdherenceCommand;
    agent?: string;
    minRuns?: number;
  },
): Promise<AdherenceCompare> {
  const { scope, repo, agent, minRuns } = window;
  const command = window.command ?? "dev-task";
  const periods = comparePeriods(
    { from: window.from, to: window.to },
    { from: window.baselineFrom, to: window.baselineTo },
  );
  const since =
    periods.baseline.from < periods.current.from
      ? periods.baseline.from
      : periods.current.from;
  const facts = service.readFacts
    ? await service.readFacts(since, scope)
    : undefined;
  const read = (p: ComparePeriod) =>
    service.report(p.from, p.to, agent, command, {
      scope,
      bulk: true,
      skipCost: true,
      ...(facts !== undefined ? { facts } : {}),
    });
  const [current, baseline] = await Promise.all([
    read(periods.current),
    read(periods.baseline),
  ]);
  return buildAdherenceCompare(command, current, baseline, {
    periods,
    repo,
    minRuns,
    scope,
    agent,
  });
}

// ─── Skipped steps and per-item runs (readonly-mcp-server 6.3) ───────────────

export const SKIPPED_STEPS_DEFAULT_LIMIT = 100;
export const SKIPPED_STEPS_MAX_LIMIT = 1000;

export interface AdherenceSkippedPage {
  from: string | null;
  to: string | null;
  accountId: string | null;
  command: AdherenceCommand | null;
  repo: string | null;
  agent: string | null;
  /** Rows matching the filters, before paging. */
  total: number;
  limit: number;
  offset: number;
  /** Offset of the next page; null on the last page. */
  nextOffset: number | null;
  rows: SkippedStepRow[];
  /**
   * Set when the window's task-store facts could not be read in full, so rows
   * may be missing or lack repo, PR and reason.
   */
  truncated?: true;
}

/**
 * The rows the metrics skipped-steps CSV serves, as one page: each requested
 * command (default all three) read as per-run rows, run through
 * skippedStepRows, filtered by `repo` (the run's PR
 * repo) and paged by `limit`/`offset`. Each command is read in bulk from one
 * shared read of the window's task-store facts, so task-store requests do not
 * grow with the run count; a failed facts read sets `truncated`.
 */
export async function adherenceSkippedSteps(
  service: Pick<AdherenceService, "report"> &
    Partial<Pick<AdherenceService, "readFacts">>,
  window: {
    from?: string;
    to?: string;
    scope: AccountScope;
    command?: AdherenceCommand;
    repo?: string;
    agent?: string;
    limit?: number;
    offset?: number;
  },
): Promise<AdherenceSkippedPage> {
  const { from, to, scope, command, repo, agent } = window;
  const limit = Math.min(
    Math.max(1, window.limit ?? SKIPPED_STEPS_DEFAULT_LIMIT),
    SKIPPED_STEPS_MAX_LIMIT,
  );
  const offset = Math.max(0, window.offset ?? 0);
  // The commands read the same window of task-store facts: read once.
  const facts = service.readFacts
    ? await service.readFacts(from, scope)
    : undefined;
  const all: SkippedStepRow[] = [];
  for (const c of command ? [command] : SUMMARY_COMMANDS) {
    const report = await service.report(from, to, agent, c, {
      scope,
      bulk: true,
      allItemRuns: true,
      skipCost: true,
      ...(facts !== undefined ? { facts } : {}),
    });
    const rows = skippedStepRows(report.itemRuns ?? []);
    all.push(...(repo ? rows.filter((r) => r.repo === repo) : rows));
  }
  const rows = all.slice(offset, offset + limit);
  return {
    from: from ?? null,
    to: to ?? null,
    accountId: scopeAccountId(scope) ?? null,
    command: command ?? null,
    repo: repo ?? null,
    agent: agent ?? null,
    total: all.length,
    limit,
    offset,
    nextOffset: offset + rows.length < all.length ? offset + rows.length : null,
    rows,
    ...(facts === null ? { truncated: true as const } : {}),
  };
}

export interface AdherenceItemRuns {
  itemId: string;
  accountId: string | null;
  command: AdherenceCommand | null;
  /** Every run on the item, oldest first, with each step's result. */
  runs: ItemRunRow[];
}

/**
 * Every run on one task or PR with each step's result, proof kind and
 * reason: the detailed report's `itemId` lookup, without the report totals.
 * `command` omitted reads dev-task, review and patch.
 */
export async function adherenceItemRuns(
  service: Pick<AdherenceService, "report">,
  params: {
    itemId: string;
    from?: string;
    to?: string;
    scope: AccountScope;
    command?: AdherenceCommand;
  },
): Promise<AdherenceItemRuns> {
  const { itemId, from, to, scope, command } = params;
  const runs: ItemRunRow[] = [];
  for (const c of command ? [command] : SUMMARY_COMMANDS) {
    const report = await service.report(from, to, undefined, c, {
      itemId,
      scope,
    });
    runs.push(...(report.itemRuns ?? []));
  }
  runs.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  return {
    itemId,
    accountId: scopeAccountId(scope) ?? null,
    command: command ?? null,
    runs,
  };
}
