/**
 * admin/src/coding/dev-task-adherence-reasons.ts
 * Read-only mapping from fields the task store already holds to the reason
 * entry of a skipped step on a per-item run row (adherence-reasons 4.1).
 * Nothing here fetches or writes; absent stored data reads "not recorded".
 */

export const REASON_NOT_RECORDED = "not recorded";

/** Where a reason came from. */
export type ReasonSource =
  | "verification-check"
  | "gate"
  | "task-blocked"
  | "run-skip"
  | "task-skip"
  | "self-reported";

/** Reason text of a gate miss for a step the run stated nothing about. */
export const REASON_NO_REASON_GIVEN = "no reason given";

/** One `[missed-step:<id>] <text>` line the run stated (parsed by the agent). */
export interface StatedReason {
  step: string;
  reason: string;
}

/**
 * Validate stored stated reasons: unknown shapes yield [] and malformed
 * entries are dropped. Never throws.
 */
export function parseStatedReasons(raw: unknown): StatedReason[] {
  if (!Array.isArray(raw)) return [];
  const out: StatedReason[] = [];
  for (const r of raw) {
    if (r && typeof r === "object") {
      const { step, reason } = r as { step?: unknown; reason?: unknown };
      if (
        typeof step === "string" &&
        step !== "" &&
        typeof reason === "string" &&
        reason.trim() !== ""
      ) {
        out.push({ step, reason: reason.trim() });
      }
    }
  }
  return out;
}

export interface ReasonEntry {
  reason: string;
  /** Absent only for the "not recorded" fallback. */
  source?: ReasonSource;
}

export const NOT_RECORDED: ReasonEntry = { reason: REASON_NOT_RECORDED };

export interface StoredCheck {
  status: string;
  checkName?: string;
  reasonCategory?: string | null;
  learnedFromCategory?: string | null;
}

export interface StoredReasonContext {
  /** Verification checks recorded against the task. */
  checks?: StoredCheck[];
  /** Matched gate record of the run. */
  gate?: {
    outcome: string;
    missing?: string[];
    reason?: string;
    /** Reasons the run stated for steps it missed (self-reported). */
    statedReasons?: StatedReason[];
  } | null;
  /** Task blockedReason / blockedReasonCode (the block-episode code). */
  blockedReason?: string | null;
  blockedReasonCode?: string | null;
}

export interface StepReasonInput {
  stepNumber: string;
  /** Required dispatch types of the gate that belong to this step, if any. */
  dispatchTypes?: (missing: string[]) => string[];
  /** The step is the verification (pre-ship checks) step. */
  verification?: boolean;
}

/** Reason entry for one skipped step from stored fields, in priority order. */
export function skippedStepReason(
  step: StepReasonInput,
  ctx: StoredReasonContext,
): ReasonEntry {
  if (step.verification) {
    const c = (ctx.checks ?? []).find(
      (k) =>
        (k.status === "skipped" || k.status === "timed_out") &&
        !!k.reasonCategory,
    );
    if (c?.reasonCategory) {
      const learned = c.learnedFromCategory
        ? ` (learned from ${c.learnedFromCategory})`
        : "";
      return {
        reason: `${c.reasonCategory}${learned}`,
        source: "verification-check",
      };
    }
  }
  if (ctx.gate?.outcome === "miss" && step.dispatchTypes) {
    const types = step.dispatchTypes(ctx.gate.missing ?? []);
    if (types.length > 0) {
      // Self-reported: labelled as such, never alters gate outcome or rates.
      // A miss with no matching stated line reads "no reason given" (no
      // source: nothing was reported, so there is nothing to attribute).
      const stated = (ctx.gate.statedReasons ?? []).find(
        (r) => r.step === step.stepNumber || types.includes(r.step),
      );
      if (stated) return { reason: stated.reason, source: "self-reported" };
      return { reason: REASON_NO_REASON_GIVEN };
    }
  }
  if (ctx.blockedReason) {
    const code = ctx.blockedReasonCode ? ` [${ctx.blockedReasonCode}]` : "";
    return {
      reason: `blocked: ${ctx.blockedReason}${code}`,
      source: "task-blocked",
    };
  }
  return NOT_RECORDED;
}

/** Reason of a gate-exempt run: the gate's own reason. */
export function exemptRunReason(reason: string | undefined): ReasonEntry {
  return reason ? { reason, source: "gate" } : NOT_RECORDED;
}

/**
 * Reason of a did-nothing run: the run's skip reason, plus the item's last
 * skip reason when it differs. The run's own reason decides the source.
 */
export function didNothingReason(
  runSkipReason: string | null | undefined,
  itemLastSkipReason: string | null | undefined,
): ReasonEntry {
  if (runSkipReason) {
    return {
      reason:
        itemLastSkipReason && itemLastSkipReason !== runSkipReason
          ? `${runSkipReason} (item last skip: ${itemLastSkipReason})`
          : runSkipReason,
      source: "run-skip",
    };
  }
  if (itemLastSkipReason) {
    return { reason: itemLastSkipReason, source: "task-skip" };
  }
  return NOT_RECORDED;
}
