/**
 * agent/src/coding/dispatch-gate.ts
 *
 * Pure evaluator for the required-dispatch gate. Given the telemetry of a
 * finished phase run, decides whether every mandatory subagent dispatch
 * happened (pass), some are missing (miss) or the run is exempt.
 *
 * Not yet called by the runtime; no I/O, no clock.
 */

export const DEFAULT_REVIEWER_TYPE = "shipwright:code-reviewer";
export const DEFAULT_IMPLEMENTATION_TYPE = "general-purpose";
export const FINDING_VERIFIER_TYPE = "shipwright:finding-verifier";
export const MAX_REVIEW_TYPES = 5;

export type GatePhase = "review" | "dev-task";
export type GateMode = "off" | "shadow" | "enforce";

/** One required-steps/*.json step (only the fields the gate reads). */
export interface RequiredStep {
  stepNumber: string;
  mandatory: boolean;
  measurable: boolean;
  proofOfRunning: string;
}

export interface SubagentRow {
  subagent_type: string;
}

export interface GateInput {
  phase: GatePhase;
  mode: GateMode;
  /** Subagent dispatch rows observed for the run. */
  telemetry: readonly SubagentRow[];
  /** Markers emitted in the run output, e.g. `[silent]`, `[skip-reason:x]`. */
  markers: readonly string[];
  /** A [silent] run that made progress is judged as work, not exempt. */
  silentMadeProgress?: boolean;
  /** Parsed review phaseMethodology types (review phase only). */
  configuredReviewTypes?: readonly string[];
  /** Configured dev-task implementation subagent type. */
  implementationType?: string;
  requiredSteps: readonly RequiredStep[];
  /** Task ended blocked or failed. */
  taskOutcome?: "blocked" | "failed" | "ok";
  /** Review stopped because the PR was already staged or reviewed. */
  stoppedAs?: "staged" | "already-reviewed";
}

export type GateResult =
  | { kind: "skipped" }
  | { kind: "pass"; verifier: VerifierReport }
  | { kind: "miss"; missing: string[]; verifier: VerifierReport }
  | { kind: "exempt"; reason: string };

export interface VerifierReport {
  /** null when the run had a single reviewer (verifier not applicable). */
  ran: boolean | null;
}

/**
 * Parse the review phaseMethodology value: comma list of up to 5 entries,
 * each `type` or `type@model`. The `@model` suffix is stripped; duplicates
 * collapse; an unset/empty value yields the default reviewer.
 */
export function parseReviewTypes(value: string | null | undefined): string[] {
  const types: string[] = [];
  for (const raw of (value ?? "").split(",")) {
    const type = raw.split("@")[0]?.trim();
    if (type && !types.includes(type)) types.push(type);
    if (types.length >= MAX_REVIEW_TYPES) break;
  }
  return types.length > 0 ? types : [DEFAULT_REVIEWER_TYPE];
}

const EXPLICIT_TYPE = /\((shipwright:[\w-]+)\)/;
const EXPLICIT_TYPE_LEADING = /^agent dispatch of (shipwright:[\w-]+)/;

/** Derive the subagent types a phase must dispatch from its required steps. */
export function requiredTypes(input: GateInput): string[] {
  const types: string[] = [];
  const add = (t: string) => {
    if (!types.includes(t)) types.push(t);
  };
  for (const step of input.requiredSteps) {
    const proof = step.proofOfRunning;
    if (!step.mandatory || !step.measurable || !proof.startsWith("agent dispatch")) {
      continue;
    }
    const explicit = proof.match(EXPLICIT_TYPE) ?? proof.match(EXPLICIT_TYPE_LEADING);
    if (input.phase === "review" && proof.includes("configured")) {
      for (const t of input.configuredReviewTypes ?? [DEFAULT_REVIEWER_TYPE]) add(t);
    } else if (explicit?.[1]) {
      add(explicit[1]);
    } else if (input.phase === "dev-task") {
      add(input.implementationType ?? DEFAULT_IMPLEMENTATION_TYPE);
    }
  }
  return types;
}

function exemptReason(input: GateInput): string | null {
  const skip = input.markers.find((m) => m.startsWith("[skip-reason:"));
  if (input.markers.includes("[silent]")) {
    if (input.silentMadeProgress && !skip) return null;
    return "silent";
  }
  if (skip) return skip.slice(1, -1);
  if (input.stoppedAs) return input.stoppedAs;
  if (input.taskOutcome === "blocked" || input.taskOutcome === "failed") {
    return input.taskOutcome;
  }
  return null;
}

export function evaluateDispatchGate(input: GateInput): GateResult {
  if (input.mode === "off") return { kind: "skipped" };

  const reason = exemptReason(input);
  if (reason) return { kind: "exempt", reason };

  const dispatched = new Set(input.telemetry.map((r) => r.subagent_type));
  const missing = requiredTypes(input).filter((t) => !dispatched.has(t));
  const reviewerCount =
    input.phase === "review" ? (input.configuredReviewTypes?.length ?? 1) : 1;
  const verifier: VerifierReport = {
    ran: reviewerCount > 1 ? dispatched.has(FINDING_VERIFIER_TYPE) : null,
  };

  return missing.length > 0
    ? { kind: "miss", missing, verifier }
    : { kind: "pass", verifier };
}
