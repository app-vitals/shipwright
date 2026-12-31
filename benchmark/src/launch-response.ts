/**
 * Reads the event stream of one launched review (`--output-format stream-json`):
 * the model the run reported, its usage and cost, and the review contract's JSON.
 */

export interface LaunchResponse {
  reportedModel: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
  };
  /** The client's estimate, not a bill. */
  costUsd: number;
  /** The reviewer's final text; null when the run ended without one. */
  answer: string | null;
  /** The result event's subtype, for example `success`. */
  endedAs: string;
  isError: boolean;
  /** Null when the answer holds no JSON object. */
  contract: Record<string, unknown> | null;
}

/** The answer's fenced JSON block, else the whole answer. */
export function parseContract(answer: string): Record<string, unknown> | null {
  const fenced = answer.match(/```json\n([\s\S]*?)\n```/);
  try {
    const value: unknown = JSON.parse(fenced?.[1] ?? answer);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** One line's event, or nothing for a line that holds none. */
function parseEvent(line: string) {
  try {
    const event = JSON.parse(line);
    return event && typeof event === "object" ? [event] : [];
  } catch {
    return [];
  }
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("the result event lacks its usage or cost");
  return value;
}

/** Throws when the stream has no init event, or no result with its spend. */
export function parseLaunchResponse(stream: string): LaunchResponse {
  const events = stream.split("\n").flatMap(parseEvent);
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const result = events.find((e) => e.type === "result");
  if (!init || !result) throw new Error("incomplete event stream");
  const { usage } = result;
  const answer = typeof result.result === "string" ? result.result : null;
  return {
    reportedModel: init.model,
    usage: {
      inputTokens: count(usage?.input_tokens),
      outputTokens: count(usage?.output_tokens),
      cacheCreationInputTokens: count(usage?.cache_creation_input_tokens ?? 0),
      cacheReadInputTokens: count(usage?.cache_read_input_tokens ?? 0),
    },
    costUsd: count(result.total_cost_usd),
    answer,
    endedAs: String(result.subtype),
    isError: result.is_error === true,
    contract: parseContract(answer ?? ""),
  };
}
