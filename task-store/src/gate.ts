/**
 * task-store/src/gate.ts
 *
 * Required-dispatch gate outcomes (review-dispatch-gate-3.3). The loop
 * records one outcome per gated `review` / `dev-task` run via
 * POST /prs/:id/gate or POST /tasks/:id/gate; each call appends one
 * PullRequestEvent / TaskEvent row with `field: "gate"` whose `newValue` is
 * the JSON from gateEventValue(). In `report` mode that event is the only
 * write — no other column changes. In `enforce` mode (review-dispatch-gate-4.1)
 * the call also drives gateHold / gateMissCount / reviewState / blocked via
 * computeGateTransition(), in the same transaction as the event writes, and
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

export interface GateOutcomeInput {
  phase: GatePhase;
  outcome: GateOutcome;
  /** Required dispatch types the run did not make; non-empty only on a miss. */
  missing: string[];
  mode: GateMode;
  /** Why the run was exempt (e.g. `silent`, a skip reason). */
  reason?: string;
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
  /** The consecutive-miss count to store after this outcome. */
  missCount: number;
  /** Hold reason (`hold`) or blockedReason (`block`); unset otherwise. */
  reason?: string;
}

/**
 * Enforce-mode transition for one outcome, given the record's current
 * consecutive-miss count. Pure; the services apply the result.
 *   - pass: clear gateHold, reset the count to 0.
 *   - exempt: nothing changes.
 *   - miss with count 0: first miss. Review withdraws the review
 *     (reviewState -> pending); dev-task sets a gateHold. Count -> 1.
 *   - miss with count >= 1: second (or later) consecutive miss. Block with a
 *     reason naming the phase and missing types. The loop makes no third
 *     automatic attempt because a blocked record is not re-dispatched.
 */
export function computeGateTransition(input: {
  phase: GatePhase;
  outcome: GateOutcome;
  missing: string[];
  gateMissCount: number;
}): GateTransition {
  if (input.outcome === "pass") return { action: "clear", missCount: 0 };
  if (input.outcome === "exempt") {
    return { action: "none", missCount: input.gateMissCount };
  }
  const missCount = input.gateMissCount + 1;
  const types = input.missing.join(", ");
  if (input.gateMissCount >= 1) {
    return {
      action: "block",
      missCount,
      reason: `gate: ${input.phase} missing ${types} (${missCount} consecutive misses; no further automatic attempt)`,
    };
  }
  if (input.phase === "review") {
    return { action: "withdraw-review", missCount };
  }
  return {
    action: "hold",
    missCount,
    reason: `gate: ${input.phase} missing ${types}`,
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
