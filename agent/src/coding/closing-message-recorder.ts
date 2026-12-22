/**
 * adherence-reasons-5.3 — saves the closing message of each dev-task, review,
 * patch and merge dispatch as one event on the item's existing event log
 * (POST /tasks/:id/closing-message or /prs/:id/closing-message). The text is
 * scrubbed with the shared secret patterns and capped; transcripts are never
 * stored. Fail-soft: every error is logged and swallowed.
 */
import { scrubSecrets } from "./check-helpers.ts";
import {
  parseStatedReasons,
  parseStepsRan,
  type StatedReason,
  type StepRan,
} from "./stated-reasons.ts";

/** Max characters of closing message kept (before the truncation marker). */
export const CLOSING_MESSAGE_CAP = 4000;
/** Appended when the message was truncated. */
export const CLOSING_MESSAGE_TRUNCATION_MARKER = "\n…[truncated]";

const RECORDED_PHASES: readonly string[] = [
  "dev-task",
  "review",
  "patch",
  "merge",
];

/**
 * Scrubs secrets over the WHOLE text first (so a secret straddling the cap is
 * masked), then truncates to the cap and appends a visible marker.
 */
export function capClosingMessage(text: string): string {
  const scrubbed = scrubSecrets(text).trim();
  if (scrubbed.length <= CLOSING_MESSAGE_CAP) return scrubbed;
  return (
    scrubbed.slice(0, CLOSING_MESSAGE_CAP) + CLOSING_MESSAGE_TRUNCATION_MARKER
  );
}

export interface ClosingMessageRun {
  phase: string;
  itemType: "task" | "pr";
  recordId: string;
  runId?: string;
  message: string | undefined | null;
}

export type ClosingMessageRecorder = (run: ClosingMessageRun) => Promise<void>;

export function createClosingMessageRecorder(deps: {
  postClosingMessage: (
    target: { kind: "pr" | "task"; id: string },
    body: {
      runId: string;
      phase: string;
      message: string;
      statedReasons?: StatedReason[];
      stepsRan?: StepRan[];
    },
  ) => Promise<unknown>;
}): ClosingMessageRecorder {
  return async (run) => {
    try {
      if (!RECORDED_PHASES.includes(run.phase)) return;
      if (!run.runId) return;
      if (!run.message || run.message.trim() === "") return;
      const message = capClosingMessage(run.message);
      if (message === "") return;
      const body: Parameters<typeof deps.postClosingMessage>[1] = {
        runId: run.runId,
        phase: run.phase,
        message,
      };
      // adherence-reasons-6.2: patch and merge have no gate record, so its stated
      // reasons ride on the closing-message event. Review/dev-task reasons
      // live on their gate record instead.
      if (run.phase === "patch" || run.phase === "merge") {
        try {
          const statedReasons = parseStatedReasons(run.message);
          if (statedReasons.length > 0) body.statedReasons = statedReasons;
          const stepsRan = parseStepsRan(run.message);
          if (stepsRan.length > 0) body.stepsRan = stepsRan;
        } catch {
          // best-effort: record the message without reasons
        }
      }
      await deps.postClosingMessage(
        { kind: run.itemType === "pr" ? "pr" : "task", id: run.recordId },
        body,
      );
    } catch (err) {
      console.warn(
        `[closing-message] recording failed for ${run.recordId}: ${String(err)} — swallowing`,
      );
    }
  };
}
