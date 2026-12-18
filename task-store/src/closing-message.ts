/**
 * task-store/src/closing-message.ts
 *
 * Closing-message events (adherence-reasons-5.3). After each dev-task, review
 * and patch dispatch the loop records the run's (already scrubbed and capped)
 * closing message via POST /tasks/:id/closing-message or
 * POST /prs/:id/closing-message. Each call appends one TaskEvent /
 * PullRequestEvent row; no other state changes.
 */

import type { StatedReason, StepRan } from "./gate.ts";

/** `field` of the event row a closing-message call writes. */
export const CLOSING_MESSAGE_EVENT_FIELD = "closingMessage";
/** `method` of the event row a closing-message call writes. */
export const CLOSING_MESSAGE_EVENT_METHOD = "recordClosingMessage";
/**
 * Upper bound on `message`. The agent caps at 4000 chars plus a short
 * truncation marker; this leaves slack without letting a caller store
 * unbounded text.
 */
export const CLOSING_MESSAGE_MAX_LENGTH = 6000;

export interface ClosingMessageInput {
  runId: string;
  phase?: string;
  message: string;
  /**
   * Self-reported reasons for missed required steps (adherence-reasons-6.2),
   * saved here for phases with no gate record (patch). Event value only.
   */
  statedReasons?: StatedReason[];
  /** Steps the run states it did (one-shot-evidence 5.1). Event value only. */
  stepsRan?: StepRan[];
}

/** The JSON a closing-message event stores in `newValue`. */
export function closingMessageEventValue(input: ClosingMessageInput): string {
  return JSON.stringify({
    runId: input.runId,
    ...(input.phase !== undefined ? { phase: input.phase } : {}),
    message: input.message,
    ...(input.statedReasons !== undefined && input.statedReasons.length > 0
      ? { statedReasons: input.statedReasons }
      : {}),
    ...(input.stepsRan !== undefined && input.stepsRan.length > 0
      ? { stepsRan: input.stepsRan }
      : {}),
  });
}
