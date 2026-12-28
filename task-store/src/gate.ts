/**
 * task-store/src/gate.ts
 *
 * Required-dispatch gate outcomes (review-dispatch-gate-3.3). The loop
 * records one outcome per gated `review` / `dev-task` run via
 * POST /prs/:id/gate or POST /tasks/:id/gate; each call appends one
 * PullRequestEvent / TaskEvent row with `field: "gate"` whose `newValue` is
 * the JSON from gateEventValue(). In `report` mode that event is the only
 * write — no other column changes. In `enforce` mode (review-dispatch-gate-4.1)
 * the call also drives reviewState / blocked / blockedReason (the regular blocking
 * columns) via computeGateTransition(), with the consecutive-miss count
 * derived from the record's own gate events (consecutiveGateMisses()), in the same transaction as the event writes, and
 * each changed field gets its own event row (gateFieldChanges()).
 */

export const GATE_PHASES = ["review", "dev-task"] as const;
export const GATE_OUTCOMES = ["pass", "miss", "exempt"] as const;
export const GATE_MODES = ["report", "enforce"] as const;

/** `field` of the event row a gate call writes. */
export const GATE_EVENT_FIELD = "gate";
/** `method` of the event row a gate call writes. */
export const GATE_EVENT_METHOD = "recordGate";

export type GatePhase = (typeof GATE_PHASES)[number];
export type GateOutcome = (typeof GATE_OUTCOMES)[number];
export type GateMode = (typeof GATE_MODES)[number];

/** Caps on a stated reason; the caller scrubs secret patterns before sending. */
export const STATED_REASON_STEP_MAX_LENGTH = 100;
export const STATED_REASON_MAX_LENGTH = 300;
export const STATED_REASONS_MAX_ENTRIES = 20;

/** One self-reported reason a run gave for skipping a required step. */
export interface StatedReason {
  step: string;
  reason: string;
}

/** One step a run says it did, with its own one-line result (self-reported). */
export interface StepRan {
  step: string;
  result: string;
}

export interface GateOutcomeInput {
  phase: GatePhase;
  outcome: GateOutcome;
  /** Required dispatch types the run did not make; non-empty only on a miss. */
  missing: string[];
  mode: GateMode;
  /** Why the run was exempt (e.g. `silent`, a skip reason). */
  reason?: string;
  /** Id of the loop run the outcome belongs to; stored in the event value only. */
  runId?: string;
  /**
   * Self-reported reasons for missed required steps. Stored on the event value
   * only; never read by the gate transition, so the outcome is unaffected.
   */
  statedReasons?: StatedReason[];
  /**
   * Steps the run states it did (`[step-ran:<id>] <result>`). Event value
   * only, like statedReasons; never read by the gate transition.
   */
  stepsRan?: StepRan[];
}

/**
 * Cross-field rule the body schema can't express: a `miss` names at least
 * one missing type, and `pass` / `exempt` name none. Returns the error
 * message, or null when the input is consistent.
 */
export function gateInputError(input: GateOutcomeInput): string | null {
  if (input.outcome === "miss" && input.missing.length === 0) {
    return "outcome 'miss' requires at least one entry in missing";
  }
  if (input.outcome !== "miss" && input.missing.length > 0) {
    return `outcome '${input.outcome}' must not list missing types`;
  }
  return null;
}

/** The JSON a gate event stores in `newValue`. */
export function gateEventValue(input: GateOutcomeInput): string {
  return JSON.stringify({
    phase: input.phase,
    outcome: input.outcome,
    missing: input.missing,
    mode: input.mode,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(input.statedReasons !== undefined && input.statedReasons.length > 0
      ? { statedReasons: input.statedReasons }
      : {}),
    ...(input.stepsRan !== undefined && input.stepsRan.length > 0
      ? { stepsRan: input.stepsRan }
      : {}),
  });
}

export type GateAction =
  | "none"
  | "clear"
  | "withdraw-review"
  | "hold"
  | "block";

export interface GateTransition {
  action: GateAction;
  /** PR blockedReason (`hold`) or task/PR blockedReason (`block`); unset otherwise. */
  reason?: string;
}

/** Prefix of every blockedReason a gate miss writes. */
export const GATE_REASON_PREFIX = "gate:";

/** True when a blockedReason was written by a gate miss (so a pass may clear it). */
export function isGateBlockReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && reason.startsWith(GATE_REASON_PREFIX);
}

/** How many recent gate events to read when deriving the consecutive-miss count. */
export const GATE_EVENT_LOOKBACK = 50;

/**
 * Consecutive-miss count derived from a record's gate events. `rows` are the
 * record's `field: "gate"` events strictly BEFORE the one being recorded,
 * newest first. Counts misses until the first `pass`; `exempt` events (and
 * unparseable rows) are skipped without resetting the streak.
 */
export function consecutiveGateMisses(
  rows: readonly { newValue: string | null }[],
): number {
  let count = 0;
  for (const row of rows) {
    let outcome: unknown;
    try {
      outcome = JSON.parse(row.newValue ?? "null")?.outcome;
    } catch {
      continue;
    }
    if (outcome === "pass") break;
    if (outcome === "miss") count += 1;
  }
  return count;
}

/**
 * The consecutive-miss count after recording `outcome`, given the misses
 * before it (consecutiveGateMisses()). An enforce-mode gate response carries
 * it as `gateMissCount` so the agent's first-miss reaction (which acts only
 * when it is 1) can tell a first miss from a later one without a counter
 * column: a miss adds one, a pass resets to 0, an exempt leaves it.
 */
export function gateMissCountAfter(
  outcome: GateOutcome,
  priorMisses: number,
): number {
  if (outcome === "miss") return priorMisses + 1;
  if (outcome === "pass") return 0;
  return priorMisses;
}

/**
 * Enforce-mode transition for one outcome, given the record's consecutive
 * misses before this one (consecutiveGateMisses()). Pure; the services apply
 * the result through the regular blocking columns.
 *   - pass: clear a gate-written block.
 *   - exempt: nothing changes.
 *   - miss with 0 prior: first miss. Review withdraws the review
 *     (reviewState -> pending); dev-task blocks the PR with a `gate:` reason.
 *   - miss with >= 1 prior: second (or later) consecutive miss. Block with a
 *     reason naming the phase and missing types. The loop makes no third
 *     automatic attempt because a blocked record is not re-dispatched.
 */
export function computeGateTransition(input: {
  phase: GatePhase;
  outcome: GateOutcome;
  missing: string[];
  consecutiveMisses: number;
}): GateTransition {
  if (input.outcome === "pass") return { action: "clear" };
  if (input.outcome === "exempt") return { action: "none" };
  const types = input.missing.join(", ");
  if (input.consecutiveMisses >= 1) {
    return {
      action: "block",
      reason: `${GATE_REASON_PREFIX} ${input.phase} missing ${types} (${input.consecutiveMisses + 1} consecutive misses; no further automatic attempt)`,
    };
  }
  if (input.phase === "review") return { action: "withdraw-review" };
  return {
    action: "hold",
    reason: `${GATE_REASON_PREFIX} ${input.phase} missing ${types}`,
  };
}

/**
 * One `{ field, oldValue, newValue }` per listed field whose stringified value
 * differs between `before` and `after` — the extra event rows an enforce call
 * writes so history shows why state changed.
 */
export function gateFieldChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields: readonly string[],
): { field: string; oldValue: string | null; newValue: string | null }[] {
  const str = (v: unknown) =>
    v === null || v === undefined ? null : String(v);
  const out: {
    field: string;
    oldValue: string | null;
    newValue: string | null;
  }[] = [];
  for (const field of fields) {
    const oldValue = str(before[field]);
    const newValue = str(after[field]);
    if (oldValue !== newValue) out.push({ field, oldValue, newValue });
  }
  return out;
}

/** PR columns a gate call's block / unblock can change. */
export const GATE_PR_BLOCK_FIELDS = [
  "blocked",
  "blockedReason",
  "blockedAt",
] as const;

/**
 * The PR block columns a transition writes, or null for no change.
 *   - hold / block: blocked=true with the gate reason. A hold never overwrites
 *     a block some other mechanism set.
 *   - clear: unblocks only when the current blockedReason starts with `gate:`.
 */
export function gatePrBlockChange(
  pr: { blocked: boolean; blockedReason: string | null },
  t: GateTransition,
  at: string,
): {
  blocked: boolean;
  blockedReason: string | null;
  blockedAt: string | null;
} | null {
  if (t.action === "hold" || t.action === "block") {
    if (t.action === "hold" && pr.blocked) return null;
    return { blocked: true, blockedReason: t.reason ?? null, blockedAt: at };
  }
  if (
    t.action === "clear" &&
    pr.blocked &&
    isGateBlockReason(pr.blockedReason)
  ) {
    return { blocked: false, blockedReason: null, blockedAt: null };
  }
  return null;
}
