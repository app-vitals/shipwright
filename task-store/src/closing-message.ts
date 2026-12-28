/**
 * task-store/src/closing-message.ts
 *
 * Closing-message events (adherence-reasons-5.3). After each dev-task, review
 * and patch dispatch the loop records the run's (already scrubbed and capped)
 * closing message via POST /tasks/:id/closing-message or
 * POST /prs/:id/closing-message. Each call appends one TaskEvent /
 * PullRequestEvent row; no other state changes. Readers get the stored value
 * back through parseClosingMessageEventValue(), which drops the message text.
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

/** A closing-message event as read back: never carries the message text. */
export interface ClosingEvent {
  runId: string;
  statedReasons: StatedReason[];
  stepsRan: StepRan[];
}

/**
 * The entries of `raw` whose `step` and `key` are both strings, copying only
 * those two properties so nothing else stored on an entry is passed on.
 */
function stepEntries<K extends string>(
  raw: unknown,
  key: K,
): ({ step: string } & Record<K, string>)[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const step = entry?.step;
    const text = entry?.[key];
    return typeof step === "string" && typeof text === "string"
      ? [{ step, [key]: text } as { step: string } & Record<K, string>]
      : [];
  });
}

/**
 * Read a closing-message event's `newValue`. Null when it is not a JSON object
 * with a non-empty `runId`; absent or malformed arrays read as empty.
 */
export function parseClosingMessageEventValue(
  raw: string | null,
): ClosingEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
  const { runId, statedReasons, stepsRan } = (value ?? {}) as Record<
    string,
    unknown
  >;
  if (typeof runId !== "string" || runId === "") return null;
  return {
    runId,
    statedReasons: stepEntries(statedReasons, "reason"),
    stepsRan: stepEntries(stepsRan, "result"),
  };
}
