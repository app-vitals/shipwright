/**
 * task-store/src/closing-message.ts
 *
 * Closing-message events (adherence-reasons-5.3). After each dev-task, review
 * and patch dispatch the loop records the run's (already scrubbed and capped)
 * closing message via POST /tasks/:id/closing-message or
 * POST /prs/:id/closing-message. Each call appends one TaskEvent /
 * PullRequestEvent row; no other state changes.
 */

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
}

/** The JSON a closing-message event stores in `newValue`. */
export function closingMessageEventValue(input: ClosingMessageInput): string {
  return JSON.stringify({
    runId: input.runId,
    ...(input.phase !== undefined ? { phase: input.phase } : {}),
    message: input.message,
  });
}
