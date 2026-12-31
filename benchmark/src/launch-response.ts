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
  /** Null when the answer holds no JSON object. */
  contract: Record<string, unknown> | null;
}

/** The answer's fenced JSON block, else the whole answer. */
function parseContract(answer: string): Record<string, unknown> | null {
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

/** Throws when the stream has no init event or no result event. */
export function parseLaunchResponse(stream: string): LaunchResponse {
  const events = stream
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const result = events.find((e) => e.type === "result");
  if (!init || !result) throw new Error("incomplete event stream");
  return {
    reportedModel: init.model,
    usage: {
      inputTokens: result.usage.input_tokens,
      outputTokens: result.usage.output_tokens,
      cacheCreationInputTokens: result.usage.cache_creation_input_tokens,
      cacheReadInputTokens: result.usage.cache_read_input_tokens,
    },
    costUsd: result.total_cost_usd,
    contract: parseContract(result.result ?? ""),
  };
}
