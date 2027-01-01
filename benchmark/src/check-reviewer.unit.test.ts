/** What check-reviewer says about the record of the one unit it ran. */
import { describe, expect, test } from "bun:test";
import { reportAttempts } from "./check-reviewer.ts";
import { CONTRACT_FAILURE } from "./run-unit.ts";

const finding = {
  title: "Made-up finding",
  file: "src/example.ts",
  line: 7,
  severity: "important",
  confidence: 80,
  description: "Made-up description.",
};
const answer = (value: unknown) =>
  `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

const ok = { error: null, rawResponse: answer({}) };
const invalid = (rawResponse: string | null) => ({
  error: `${CONTRACT_FAILURE}: made up`,
  rawResponse,
});
const report = (...attempts: Parameters<typeof reportAttempts>[1]) =>
  reportAttempts("mine", attempts);

describe("check-reviewer's report", () => {
  test("says a valid answer meets the contract", () => {
    expect(report(ok)).toEqual({
      code: 0,
      lines: ["mine: meets the review contract"],
    });
  });

  test("names a missing findings list", () => {
    const { code, lines } = report(
      invalid(answer({ recommendation: "APPROVE" })),
    );
    expect(code).toBe(1);
    expect(lines).toEqual([
      "mine: does not meet the review contract",
      "  findings: is required",
    ]);
  });

  test("names every missing or malformed field", () => {
    const { file: _file, ...rest } = finding;
    const { lines } = report(
      invalid(answer({ findings: [{ ...rest, confidence: "high" }] })),
    );
    expect(lines.slice(1)).toEqual([
      "  recommendation: is required",
      "  findings[0].file: is required",
      "  findings[0].confidence: must be of type number",
    ]);
  });

  test.each([null, "no JSON here"])(
    "names the answer itself for %p",
    (text) => {
      expect(report(invalid(text)).lines.slice(1)).toEqual([
        "  (root): must be of type object",
      ]);
    },
  );

  test("keeps the verdict of an answer when the retry gave none", () => {
    const { lines } = report(invalid(answer({ findings: [] })), {
      error: "the run ended with an error (error_max_budget_usd)",
      rawResponse: null,
    });
    expect(lines).toEqual([
      "mine: does not meet the review contract",
      "  recommendation: is required",
    ]);
  });

  test("says when only the retry met the contract", () => {
    const { code, lines } = report(invalid(answer({ findings: [] })), ok);
    expect(code).toBe(0);
    expect(lines).toEqual([
      "mine: meets the review contract",
      "  only on the second attempt; the first answer had:",
      "  recommendation: is required",
    ]);
  });

  test.each([
    "the client timed out after 600000 ms",
    "the client ended with exit code 1; stderr: not signed in",
    "the run ended with an error (error_max_budget_usd)",
    "incomplete event stream",
  ])("does not judge the contract of a run that failed: %s", (error) => {
    expect(report({ error, rawResponse: null })).toEqual({
      code: 1,
      lines: [
        `mine: the contract was not checked, the review did not run to an answer: ${error}`,
      ],
    });
  });
});
