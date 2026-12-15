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
  | "task-skip";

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
  gate?: { outcome: string; missing?: string[]; reason?: string } | null;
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
      return { reason: `missing ${types.join(", ")}`, source: "gate" };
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
