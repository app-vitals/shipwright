/**
 * admin/src/coding/adherence-reasons.ts
 * Read-only mapping from fields the task store already holds to the reason
 * entry of a skipped step on a per-item run row (adherence-reasons 4.1).
 * Nothing here fetches or writes; absent stored data reads "not recorded".
 */

export const REASON_NOT_RECORDED = "not recorded";

/** Reason of a dispatch-proven step on a run whose record was lost or cut off. */
export const REASON_LOST_RECORD = "run did not finish; no record";
/** Review step 7 with no recorded gate event: the list at the time is unknown. */
export const REASON_REVIEWER_LIST_UNKNOWN =
  "reviewer list at the time is not known";

/** Review step 10.4 with no scan status to prove it: unmeasured, with this. */
export const REASON_NO_SCAN_STATUS = "no scan status stored";

/** Where a reason came from. */
export type ReasonSource =
  | "verification-check"
  | "gate"
  | "task-blocked"
  | "run-skip"
  | "task-skip"
  | "self-reported"
  | "docs-skip";

/** Reason of a skipped step on a recorded run that has no line for it. */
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

/** One `[step-ran:<id>] <result>` line the run stated (parsed by the agent). */
export interface StepRan {
  step: string;
  result: string;
}

/**
 * Validate stored steps-ran entries: unknown shapes yield [] and malformed
 * entries are dropped. Never throws.
 */
export function parseStepsRan(raw: unknown): StepRan[] {
  if (!Array.isArray(raw)) return [];
  const out: StepRan[] = [];
  for (const r of raw) {
    if (r && typeof r === "object") {
      const { step, result } = r as { step?: unknown; result?: unknown };
      if (
        typeof step === "string" &&
        step !== "" &&
        typeof result === "string" &&
        result.trim() !== ""
      ) {
        out.push({ step, result: result.trim() });
      }
    }
  }
  return out;
}

/**
 * Aliases agents use for a step, besides its number, by command and step.
 * Lower case, without the `step-` prefix. Short and fixed: an id that matches
 * neither the number nor an alias is ignored, never guessed.
 */
export const STEP_ID_ALIASES: Record<string, Record<string, string[]>> = {
  "dev-task": {
    "5": ["implementation-dispatch", "dispatch-implementation-subagent"],
    "6": ["simplify"],
    "6.5": ["spec-compliance", "spec-compliance-check"],
    "7": ["requirements-verification"],
    "8": ["pre-ship-checks"],
    "8.5": ["docs-refresh", "auto-refresh-docs", "docs-refresher"],
    "9": ["push-and-pr"],
    "9b": ["ci-gate"],
    "10": ["update-queue", "handoff"],
  },
  review: {
    "7": ["deep-review", "code-reviewer"],
    "11b": ["mark-posted"],
  },
  patch: {
    "4b": ["conflict-resolution"],
    "5b": ["fix-dispatch"],
    "6c": ["ci-fix-dispatch"],
  },
};

const STEP_NUMBER_ID = /^(\d+[a-z]?(?:\.\d+[a-z]?)?)(?:-.+)?$/;

/**
 * Does a stated step id name this step? Case-insensitive; accepts the bare
 * number, an optional `step-` prefix with an optional trailing name, and the
 * step's fixed aliases. `step-6` is not `6.5`; `5` is not `8.5`.
 */
export function statedIdMatchesStep(
  rawId: string,
  stepNumber: string,
  aliases: readonly string[] = [],
): boolean {
  const id = rawId
    .trim()
    .toLowerCase()
    .replace(/^step-/, "");
  if (id === "") return false;
  if (aliases.includes(id)) return true;
  const m = STEP_NUMBER_ID.exec(id);
  return m !== null && m[1] === stepNumber.toLowerCase();
}

export interface ReasonEntry {
  reason: string;
  /** Absent for the "no reason given" and "not recorded" answers. */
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
  /**
   * Stated reasons of the run's matched closing-message event, read after the
   * gate record's (patch and merge have only these). Self-reported, like the
   * gate's. Absent = no event matched; an empty list = an event with no line.
   */
  statedReasons?: StatedReason[];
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
  /** Aliases that name this step in a stated reason (STEP_ID_ALIASES). */
  aliases?: readonly string[];
  /**
   * The task's docsSkipReason, passed only for step 8.5 and only when it can
   * belong to this run (a single run of the item).
   */
  docsSkipReason?: string | null;
}

/** The types the gate recorded missing that belong to this step (lower case). */
function missedStepTypes(
  step: StepReasonInput,
  ctx: StoredReasonContext,
): string[] {
  const types =
    ctx.gate?.outcome === "miss" && step.dispatchTypes
      ? step.dispatchTypes(ctx.gate.missing ?? [])
      : [];
  return types.map((t) => t.toLowerCase());
}

/**
 * The line the run stated for this step, by step id or missed dispatch type:
 * the gate record's first, then the closing message's. Self-reported; the only
 * reason an unmeasured step takes from the run.
 */
export function statedStepReason(
  step: StepReasonInput,
  ctx: StoredReasonContext,
): ReasonEntry | undefined {
  const types = missedStepTypes(step, ctx);
  const stated = [
    ...(ctx.gate?.statedReasons ?? []),
    ...(ctx.statedReasons ?? []),
  ].find(
    (r) =>
      statedIdMatchesStep(r.step, step.stepNumber, step.aliases) ||
      types.includes(r.step.trim().toLowerCase()),
  );
  return stated
    ? { reason: stated.reason, source: "self-reported" }
    : undefined;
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
  const docsSkip = step.docsSkipReason?.trim();
  if (docsSkip) return { reason: docsSkip, source: "docs-skip" };
  // Self-reported: labelled as such, never alters gate outcome or rates. A
  // stated line that names this step is used for any skipped step.
  const stated = statedStepReason(step, ctx);
  if (stated) return stated;
  // A run that stopped early stores its tag as the gate's reason; other gate
  // reasons (silent, blocked, failed) are not skip reasons.
  const runSkip = ctx.gate?.reason;
  if (runSkip?.startsWith("skip-reason:")) {
    return { reason: runSkip, source: "run-skip" };
  }
  // A miss with no matching stated line reads "no reason given" (no source:
  // nothing was reported, so there is nothing to attribute). It ranks above a
  // task block, unlike the same answer for any other recorded run below.
  if (missedStepTypes(step, ctx).length > 0) {
    return { reason: REASON_NO_REASON_GIVEN };
  }
  if (ctx.blockedReason) {
    const code = ctx.blockedReasonCode ? ` [${ctx.blockedReasonCode}]` : "";
    return {
      reason: `blocked: ${ctx.blockedReason}${code}`,
      source: "task-blocked",
    };
  }
  // The run has a gate record or a closing-message event with no line for the
  // step: it gave no reason. With neither, nothing was recorded.
  if (ctx.gate || ctx.statedReasons) return { reason: REASON_NO_REASON_GIVEN };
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
