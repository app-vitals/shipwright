import { describe, expect, it } from "bun:test";
import { outputViolations } from "./review-output.ts";

const finding = () => ({
  title: "Made-up finding",
  file: "src/a.ts",
  line: 3,
  severity: "important",
  confidence: 80,
  description: "Made-up description.",
});
const answer = (over: Record<string, unknown> = {}) => ({
  findings: [finding()],
  recommendation: "COMMENT",
  ...over,
});
const fields = (value: unknown) => outputViolations(value).map((v) => v.field);

describe("outputViolations", () => {
  it("accepts the contract's shape, with and without its other fields", () => {
    expect(fields(answer())).toEqual([]);
    expect(fields(answer({ findings: [], recommendation: "APPROVE" }))).toEqual(
      [],
    );
    expect(fields(answer({ summary: "s", strengths: [], extra: 1 }))).toEqual(
      [],
    );
    expect(
      fields(answer({ findings: [{ ...finding(), line: null }] })),
    ).toEqual([]);
  });

  it("names each missing or malformed field", () => {
    expect(fields(null)).toEqual(["(root)"]);
    expect(fields({ error: "diff file missing" })).toEqual([
      "findings",
      "recommendation",
    ]);
    const { file: _file, ...noFile } = finding();
    expect(fields(answer({ findings: [finding(), noFile] }))).toEqual([
      "findings[1].file",
    ]);
    const bad = { ...finding(), line: "3", severity: "high", confidence: 101 };
    expect(fields(answer({ findings: [bad] }))).toEqual([
      "findings[0].line",
      "findings[0].severity",
      "findings[0].confidence",
    ]);
  });
});
