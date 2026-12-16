/**
 * adherence-reasons-5.3 — saves the closing message of each dev-task, review
 * and patch dispatch as one event on the item's existing event log
 * (POST /tasks/:id/closing-message or /prs/:id/closing-message). The text is
 * scrubbed with the shared secret patterns and capped; transcripts are never
 * stored. Fail-soft: every error is logged and swallowed.
 */
import { scrubSecrets } from "./check-helpers.ts";

/** Max characters of closing message kept (before the truncation marker). */
export const CLOSING_MESSAGE_CAP = 4000;
/** Appended when the message was truncated. */
export const CLOSING_MESSAGE_TRUNCATION_MARKER = "\n…[truncated]";

const RECORDED_PHASES: readonly string[] = ["dev-task", "review", "patch"];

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
    body: { runId: string; phase: string; message: string },
  ) => Promise<unknown>;
}): ClosingMessageRecorder {
  return async (run) => {
    try {
      if (!RECORDED_PHASES.includes(run.phase)) return;
      if (!run.runId) return;
      if (!run.message || run.message.trim() === "") return;
      const message = capClosingMessage(run.message);
      if (message === "") return;
      await deps.postClosingMessage(
        { kind: run.itemType === "pr" ? "pr" : "task", id: run.recordId },
        { runId: run.runId, phase: run.phase, message },
      );
    } catch (err) {
      console.warn(
        `[closing-message] recording failed for ${run.recordId}: ${String(err)} — swallowing`,
      );
    }
  };
}
