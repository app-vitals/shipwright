/**
 * adherence-reasons-6.2 — parses stated-reason lines out of a run's closing
 * message. A run that skipped a required step may say why with one tagged line
 * per step: `[missed-step:<step-id>] <reason text>`. Parsing lives in the loop
 * (not the platform marker parser); the result is attached to the gate record
 * (review / dev-task) and to the closing-message event (all four phases).
 * Pure, never throws, never affects a gate outcome.
 */
import { scrubSecrets } from "./check-helpers.ts";

/** KEPT mirror of the task-store caps in task-store/src/gate.ts: the agent image ships only agent/src/coding, so it cannot import task-store. */
export const STATED_REASON_STEP_MAX_LENGTH = 100;
export const STATED_REASON_MAX_LENGTH = 300;
export const STATED_REASONS_MAX_ENTRIES = 20;

/**
 * The tag format, one per line: `[missed-step:<step-id>] <reason text>`.
 * step-id is non-empty with no whitespace or `]` (e.g. `6.5`,
 * `shipwright:code-reviewer`). Group 1 = step, group 2 = reason.
 */
export const STATED_REASON_LINE_RE =
  /^[ \t]*\[missed-step:([^\s\]]+)\][ \t]+(.+?)[ \t]*$/;

export interface StatedReason {
  step: string;
  reason: string;
}

/** `[step-ran:<step-id>] <result>`: a run's own statement that it did a step. */
export const STEP_RAN_LINE_RE =
  /^[ \t]*\[step-ran:([^\s\]]+)\][ \t]+(.+?)[ \t]*$/;

export interface StepRan {
  step: string;
  result: string;
}

/** Shared line parser: scrub, cap, dedupe by step (first wins). Never throws. */
function parseTaggedLines(
  message: string | null | undefined,
  re: RegExp,
): { step: string; text: string }[] {
  try {
    if (typeof message !== "string" || message === "") return [];
    const out: { step: string; text: string }[] = [];
    const seen = new Set<string>();
    for (const line of message.split(/\r?\n/)) {
      if (out.length >= STATED_REASONS_MAX_ENTRIES) break;
      const m = re.exec(line);
      if (!m) continue;
      const step = (m[1] ?? "").slice(0, STATED_REASON_STEP_MAX_LENGTH);
      // Scrub before capping so a secret straddling the cap is masked.
      const text = scrubSecrets(m[2] ?? "")
        .trim()
        .slice(0, STATED_REASON_MAX_LENGTH);
      if (step === "" || text === "" || seen.has(step)) continue;
      seen.add(step);
      out.push({ step, text });
    }
    return out;
  } catch {
    return [];
  }
}

export function parseStatedReasons(
  message: string | null | undefined,
): StatedReason[] {
  return parseTaggedLines(message, STATED_REASON_LINE_RE).map((e) => ({
    step: e.step,
    reason: e.text,
  }));
}

/** Parses `[step-ran:<id>] <result>` lines; same caps and scrubbing as reasons. */
export function parseStepsRan(message: string | null | undefined): StepRan[] {
  return parseTaggedLines(message, STEP_RAN_LINE_RE).map((e) => ({
    step: e.step,
    result: e.text,
  }));
}
