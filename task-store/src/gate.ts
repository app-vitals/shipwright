/**
 * task-store/src/gate.ts
 *
 * Required-dispatch gate outcomes (review-dispatch-gate-3.3). The loop
 * records one outcome per gated `review` / `dev-task` run via
 * POST /prs/:id/gate or POST /tasks/:id/gate; each call appends one
 * PullRequestEvent / TaskEvent row with `field: "gate"` whose `newValue` is
 * the JSON from gateEventValue(). In `report` mode that event is the only
 * write — no other column changes. `enforce` mode (and the transitions it
 * drives on gateHold / gateMissCount) is added separately.
 */

export const GATE_PHASES = ["review", "dev-task"] as const;
export const GATE_OUTCOMES = ["pass", "miss", "exempt"] as const;
export const GATE_MODES = ["report"] as const;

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
