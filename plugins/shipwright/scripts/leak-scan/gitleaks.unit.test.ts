import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  filterSince,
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
  it("lists each file:line once, newest first", () => {
    const f = (file: string, line: number, timestamp: string | null) => ({
      rule: "r",
      file,
      line,
      sessionId: file,
      timestamp,
    });
    const [g] = groupByRule([
      f("a", 1, "2026-01-01T00:00:00Z"),
      f("b", 2, null),
      f("c", 3, "2026-02-01T00:00:00Z"),
      f("a", 1, "2026-01-01T00:00:00Z"),
    ]);
    expect(g?.locations.map((l) => l.file)).toEqual(["c", "a", "b"]);
    expect(g?.sessions).toEqual(["c", "a", "b"]);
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

describe("filterSince", () => {
  const lines = [
    JSON.stringify({ timestamp: "2026-01-01T00:00:00Z" }),
    JSON.stringify({ timestamp: "2026-02-01T00:00:00Z" }),
    JSON.stringify({ message: "no timestamp" }),
    "not json",
  ];
  const at = (line: number) => ({ rule: "r", file: "/f.jsonl", line, sessionId: "f" });
  const read = () => lines;

  it("drops findings on lines not newer than since, per line not per file", () => {
    const out = filterSince([1, 2, 3, 4].map(at), "2026-01-15T00:00:00Z", read);
    expect(out.map((f) => f.line)).toEqual([2, 3, 4]);
  });
  it("gives an untimestamped line the next timestamped line's time", () => {
    const rows = [
      "not json",
      JSON.stringify({ timestamp: "2026-01-01T00:00:00Z" }),
      JSON.stringify({ message: "no timestamp" }),
      JSON.stringify({ timestamp: "2026-02-01T00:00:00Z" }),
      "trailing",
    ];
    const all = filterSince([1, 2, 3, 4, 5].map(at), undefined, () => rows);
    expect(all.map((f) => f.timestamp)).toEqual([
      "2026-01-01T00:00:00Z",
      "2026-01-01T00:00:00Z",
      "2026-02-01T00:00:00Z",
      "2026-02-01T00:00:00Z",
      null,
    ]);
    const recent = filterSince(
      [1, 2, 3, 4, 5].map(at),
      "2026-01-15T00:00:00Z",
      () => rows,
    );
    expect(recent.map((f) => f.line)).toEqual([3, 4, 5]);
  });
  it("keeps everything without a since", () => {
    expect(filterSince([at(1)], undefined, read)).toHaveLength(1);
  });
  it("keeps findings whose file cannot be read", () => {
    const boom = () => {
      throw new Error("ENOENT");
    };
    expect(filterSince([at(1)], "2026-12-01T00:00:00Z", boom)).toHaveLength(1);
  });
});

describe("sweepTranscripts report errors", () => {
  it("throws a fixed message on an unreadable report", () => {
    const run = (_c: string, a: string[]) => {
      if (a[0] === "dir")
        writeFileSync(a[a.indexOf("--report-path") + 1] as string, "{oops token=REDACTED");
      return { status: 0 };
    };
    expect(() => sweepTranscripts("/p", [], run)).toThrow(/^gitleaks report unreadable$/);
  });
});
