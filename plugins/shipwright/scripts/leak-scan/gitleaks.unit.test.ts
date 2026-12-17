import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  gitleaksAvailable,
  groupByRule,
  mapGitleaksReport,
  sweepTranscripts,
} from "./gitleaks.ts";

const report = [
  {
    RuleID: "github-pat",
    File: "/p/proj/sess-1.jsonl",
    StartLine: 3,
    Secret: "REDACTED",
    Match: "token=REAL-LOOKING-VALUE",
    Fingerprint: "fp-should-not-leak",
  },
  { RuleID: "github-pat", File: "/p/proj/sess-2.jsonl", StartLine: 1 },
  { RuleID: "aws-access-token", File: "/p/proj/sess-1.jsonl", StartLine: 9 },
  { nope: true },
];

describe("mapGitleaksReport", () => {
  it("keeps only rule, file, line and session id", () => {
    const out = mapGitleaksReport(report);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({
      rule: "github-pat",
      file: "/p/proj/sess-1.jsonl",
      line: 3,
      sessionId: "sess-1",
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain("REAL-LOOKING-VALUE");
    expect(text).not.toContain("fp-should-not-leak");
  });
  it("tolerates non-array input", () => {
    expect(mapGitleaksReport(null)).toEqual([]);
  });
});

describe("groupByRule", () => {
  it("groups per rule with unique sorted sessions", () => {
    const g = groupByRule(mapGitleaksReport(report));
    expect(g.map((x) => x.rule)).toEqual(["aws-access-token", "github-pat"]);
    expect(g[1]?.sessions).toEqual(["sess-1", "sess-2"]);
    expect(g[1]?.locations).toHaveLength(2);
  });
});

describe("sweepTranscripts", () => {
  it("reports skipped when gitleaks is absent", () => {
    const run = () => ({ status: null, error: new Error("ENOENT") });
    expect(gitleaksAvailable(run)).toBe(false);
    expect(sweepTranscripts("/nowhere", [], run)).toEqual({
      skipped: true,
      findings: [],
    });
  });
  it("passes --redact, filters to window files and never leaks the exit detail", () => {
    let args: string[] = [];
    const run = (_c: string, a: string[]) => {
      if (a[0] === "dir") {
        args = a;
        writeFileSync(a[a.indexOf("--report-path") + 1] as string, JSON.stringify(report));
      }
      return { status: 0 };
    };
    const r = sweepTranscripts("/p", ["/p/proj/sess-1.jsonl"], run);
    expect(args).toContain("--redact");
    expect(r.skipped).toBe(false);
    expect(r.findings.map((f) => f.sessionId)).toEqual(["sess-1", "sess-1"]);
  });
  it("throws on gitleaks failure", () => {
    const run = (_c: string, a: string[]) => ({ status: a[0] === "dir" ? 2 : 0 });
    expect(() => sweepTranscripts("/p", [], run)).toThrow("gitleaks failed (exit 2)");
  });
});
