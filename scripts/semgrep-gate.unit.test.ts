import { describe, expect, it } from "bun:test";
import { evaluateReport } from "./semgrep-gate.ts";

const report = (...severities: string[]) =>
  JSON.stringify({
    results: severities.map((severity, i) => ({
      check_id: `rule-${i}`,
      path: "src/a.ts",
      start: { line: i + 1 },
      extra: { severity, message: "m" },
    })),
    errors: [],
  });

describe("evaluateReport", () => {
  it("passes when the PR adds no findings", () => {
    expect(evaluateReport(report()).exitCode).toBe(0);
  });

  // HIGH and CRITICAL are dropped by `semgrep --severity ERROR`, so the gate
  // filters the report itself.
  it.each(["ERROR", "HIGH", "CRITICAL"])("fails on %s", (severity) => {
    const out = evaluateReport(report(severity));
    expect(out.exitCode).toBe(1);
    expect(out.lines.join("\n")).toContain(
      "::error file=src/a.ts,line=1::rule-0",
    );
  });

  it.each(["WARNING", "MEDIUM", "LOW", "INFO"])(
    "reports %s without failing",
    (severity) => {
      const out = evaluateReport(report(severity));
      expect(out.exitCode).toBe(0);
      expect(out.lines.join("\n")).toContain("rule-0");
      expect(out.lines.join("\n")).not.toContain("::error");
    },
  );

  it("fails when any one of several findings is high severity", () => {
    expect(evaluateReport(report("INFO", "ERROR")).exitCode).toBe(1);
  });

  it("escapes annotation values so a path cannot start a new command", () => {
    const text = JSON.stringify({
      results: [
        {
          check_id: "r",
          path: "a,b:c\n::stop",
          start: { line: 1 },
          extra: { severity: "ERROR" },
        },
      ],
    });
    const line = evaluateReport(text).lines[0];
    expect(line).not.toContain("\n");
    expect(line).toContain("file=a%2Cb%3Ac%0A%3A%3Astop,");
  });

  it.each(["", "not json", "{}", '{"results":{}}'])(
    "treats a malformed report %p as a scanner error",
    (text) => {
      expect(evaluateReport(text).exitCode).toBe(2);
    },
  );
});
