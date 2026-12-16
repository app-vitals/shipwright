/**
 * adherence-reasons-6.2 — parses stated-reason lines out of a run's closing
 * message. A run that skipped a required step may say why with one tagged line
 * per step: `[missed-step:<step-id>] <reason text>`. Parsing lives in the loop
 * (not the platform marker parser); the result is attached to the gate record
 * (review / dev-task) or the closing-message event (patch). Pure, never
 * throws, never affects a gate outcome.
 */
import { scrubSecrets } from "./check-helpers.ts";

/** Mirrors the task-store caps in task-store/src/gate.ts. */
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

export function parseStatedReasons(
  message: string | null | undefined,
): StatedReason[] {
  try {
    if (typeof message !== "string" || message === "") return [];
    const out: StatedReason[] = [];
    const seen = new Set<string>();
    for (const line of message.split(/\r?\n/)) {
      if (out.length >= STATED_REASONS_MAX_ENTRIES) break;
      const m = STATED_REASON_LINE_RE.exec(line);
      if (!m) continue;
      const step = (m[1] ?? "").slice(0, STATED_REASON_STEP_MAX_LENGTH);
      // Scrub before capping so a secret straddling the cap is masked.
      const reason = scrubSecrets(m[2] ?? "")
        .trim()
        .slice(0, STATED_REASON_MAX_LENGTH);
      if (step === "" || reason === "" || seen.has(step)) continue;
      seen.add(step);
      out.push({ step, reason });
    }
    return out;
  } catch {
    return [];
  }
}
