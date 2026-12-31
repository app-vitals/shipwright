import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLaunchResponse } from "./launch-response";

// Written by hand: every value in the fixture is made up.
const STREAM = readFileSync(
  join(import.meta.dir, "fixtures/launch-response.jsonl"),
  "utf8",
);

/** The fixture with its final answer replaced. */
function withAnswer(answer: string): string {
  return STREAM.trim()
    .split("\n")
    .map((line) => {
      const event = JSON.parse(line);
      if (event.type === "result") event.result = answer;
      return JSON.stringify(event);
    })
    .join("\n");
}

describe("parseLaunchResponse", () => {
  it("reads the reported model, usage, cost and contract JSON", () => {
    const response = parseLaunchResponse(STREAM);
    expect(response.reportedModel).toBe("claude-example-0");
    expect(response.usage).toEqual({
      inputTokens: 111,
      outputTokens: 222,
      cacheCreationInputTokens: 333,
      cacheReadInputTokens: 444,
    });
    expect(response.costUsd).toBe(1.25);
    expect(response.contract?.recommendation).toBe("COMMENT");
    expect(response.contract?.findings).toHaveLength(1);
  });

  it("reads a contract answered without a code fence", () => {
    const { contract } = parseLaunchResponse(withAnswer('{"findings":[]}'));
    expect(contract).toEqual({ findings: [] });
  });

  it("gives no contract for an answer without a JSON object", () => {
    for (const answer of ["no review", "[]", "```json\n{\n```"]) {
      expect(parseLaunchResponse(withAnswer(answer)).contract).toBeNull();
    }
  });

  it("refuses a stream that ended before its result", () => {
    const cut = STREAM.trim().split("\n").slice(0, -1).join("\n");
    expect(() => parseLaunchResponse(cut)).toThrow("incomplete event stream");
  });
});
