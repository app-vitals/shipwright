import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { factsFrom, keyInUse, shapeOf, verdictOf } from "./facts.ts";
import {
  filterSince,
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
  it("keeps only rule, file, line, session id and the matched value", () => {
    const out = mapGitleaksReport(report);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({
      rule: "github-pat",
      file: "/p/proj/sess-1.jsonl",
      line: 3,
      sessionId: "sess-1",
      value: "REDACTED",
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

/** Fake gitleaks: `version` prints `version`, `dir` prints `stdout`. */
const fake = (stdout: string, version = "8.27.2", status = 0) => {
  const calls: string[][] = [];
  const run = (_c: string, a: string[]) => {
    calls.push(a);
    return a[0] === "dir" ? { status, stdout } : { status: 0, stdout: `${version}\n` };
  };
  return { run, calls };
};

describe("sweepTranscripts", () => {
  it("reports skipped when gitleaks is absent", () => {
    const run = () => ({ status: null, error: new Error("ENOENT") });
    expect(sweepTranscripts([], run)).toEqual({
      skipped: "gitleaks not found on PATH",
      findings: [],
    });
  });
  it("reads the report from stdout, unredacted, and filters to window files", () => {
    const g = fake(JSON.stringify(report));
    const r = sweepTranscripts(["/p/proj/sess-1.jsonl"], g.run);
    const args = g.calls.find((a) => a[0] === "dir") as string[];
    expect(args).not.toContain("--redact");
    expect(args[args.indexOf("--report-path") + 1]).toBe("-");
    expect(r.skipped).toBeUndefined();
    expect(r.findings.map((f) => f.sessionId)).toEqual(["sess-1", "sess-1"]);
  });
  it("skips without running when the version would write `-` to a file", () => {
    for (const version of ["8.21.3", "8.19.0", "7.99.99", "version is set by build process", ""]) {
      const g = fake("[]", version);
      const r = sweepTranscripts([], g.run);
      expect(r.skipped).toMatch(/8\.21\.4/);
      expect(g.calls.some((a) => a[0] === "dir")).toBe(false);
    }
  });
  it("accepts 8.21.4 and newer, with or without a v prefix", () => {
    for (const version of ["8.21.4", "v8.30.1", "9.0.0"])
      expect(sweepTranscripts([], fake("[]", version).run).skipped).toBeUndefined();
  });
  it("throws on gitleaks failure without echoing its output", () => {
    const g = fake("token=leaky", "8.27.2", 2);
    expect(() => sweepTranscripts([], g.run)).toThrow(/^gitleaks failed \(exit 2\)$/);
  });
  it("throws a fixed message on an unreadable report", () => {
    expect(() => sweepTranscripts([], fake("{oops token=leaky").run)).toThrow(
      /^gitleaks report unreadable$/,
    );
  });
});

describe("sweepTranscripts: what gitleaks is given", () => {
  /** Records the scanned folder while it still exists. */
  const inspect = (status = 0) => {
    const seen = {
      args: [] as string[],
      mode: 0,
      links: [] as [string, string][],
    };
    const run = (_c: string, args: string[]) => {
      if (args[0] !== "dir") return { status: 0, stdout: "8.30.1" };
      const root = args[1] as string;
      seen.args = args;
      seen.mode = statSync(root).mode & 0o777;
      seen.links = readdirSync(root).map((name) => [
        name,
        readlinkSync(join(root, name)),
      ]);
      return { status, stdout: "[]" };
    };
    return { run, seen };
  };
  // Same base name in two projects.
  const files = ["/p/a/s.jsonl", "/p/b/s.jsonl"];

  it("is a private folder of one uniquely named link per file, then removed", () => {
    const g = inspect();
    sweepTranscripts(files, g.run);
    expect(g.seen.args).toContain("--follow-symlinks");
    expect(g.seen.mode).toBe(0o700);
    expect(g.seen.links.map(([, target]) => target).sort()).toEqual(files);
    for (const [name] of g.seen.links) expect(name).toMatch(/^\d+\.jsonl$/);
    expect(existsSync(g.seen.args[1] as string)).toBe(false);
  });

  it("removes the folder when gitleaks fails", () => {
    const g = inspect(2);
    expect(() => sweepTranscripts(files, g.run)).toThrow(/exit 2/);
    expect(existsSync(g.seen.args[1] as string)).toBe(false);
  });

  it("takes no argument per file", () => {
    const one = inspect();
    sweepTranscripts(files.slice(0, 1), one.run);
    const many = inspect();
    sweepTranscripts(
      Array.from({ length: 2000 }, (_, i) => `/p/a/${i}.jsonl`),
      many.run,
    );
    expect(many.seen.links).toHaveLength(2000);
    expect(many.seen.args).toHaveLength(one.seen.args.length);
  });

  it("gives an empty folder when no file is selected", () => {
    const g = inspect();
    expect(sweepTranscripts([], g.run).findings).toEqual([]);
    expect(g.seen.links).toEqual([]);
  });
});

describe("evidence facts", () => {
  const VALUE = "Zq7Rv2Kd9Wm4Xt6Bn1Yp8Lc3Hs5Jf0";
  const rows = [
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "Bash",
            input: { command: "curl -s https://api.example.com:443/v1?q=1" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: `Authorization: Bearer ${VALUE}`,
          },
        ],
      },
    },
  ].map((r) => JSON.stringify(r));
  const found = () =>
    filterSince(
      [{ rule: "r", file: "/f.jsonl", line: 2, sessionId: "f", value: VALUE }],
      undefined,
      () => rows,
    );

  it("records the program, known name and host of a match", () => {
    expect(found()[0]?.seen).toEqual({
      program: "curl",
      names: ["Authorization"],
      hosts: ["api.example.com"],
    });
  });

  it("finds a value that is escaped in the file", () => {
    const value = `${VALUE}\\/x`;
    const line = JSON.stringify({
      message: { content: `SERVICE_TOKEN=${VALUE}/x` },
    }).replace("/x", "\\/x");
    const [f] = filterSince(
      [{ rule: "r", file: "/f.jsonl", line: 1, sessionId: "f", value }],
      undefined,
      () => [line],
      new Set(["SERVICE_TOKEN"]),
    );
    expect(f?.seen?.names).toEqual(["SERVICE_TOKEN"]);
  });

  it("hands each key's matches to the caller for its facts", () => {
    const seen: unknown[] = [];
    const [group] = groupByRule(found(), (value, matches) => {
      seen.push([value, matches]);
      return {
        programs: ["curl"],
        names: [],
        destinations: ["none seen"],
        inUse: "no",
      };
    });
    expect(seen).toEqual([[VALUE, [found()[0]?.seen]]]);
    expect(group?.keys[0]?.facts?.programs).toEqual(["curl"]);
    expect(JSON.stringify(group)).not.toContain(VALUE);
  });
  it("gives each key its shape, use and verdict", () => {
    const words = "correct horse battery";
    const settings = { SERVICE_TOKEN: VALUE };
    const judged = [VALUE, words].map((value) => {
      const [group] = groupByRule(
        [{ rule: "r", file: "/f", line: 1, sessionId: "f", value }],
        (v, seen) =>
          factsFrom(seen, { inUse: keyInUse(v, [], settings), shape: shapeOf(v) }),
      );
      const facts = group?.keys[0]?.facts;
      const own = facts?.inUse === "yes";
      return [facts?.look, facts?.inUse, verdictOf(facts, { own }).verdict];
    });
    expect(judged).toEqual([
      ["random-looking", "yes", "real debt"],
      ["plain words", "no", "false alarm"],
    ]);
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
      "2026-02-01T00:00:00Z",
    ]);
    const recent = filterSince(
      [1, 2, 3, 4, 5].map(at),
      "2026-01-15T00:00:00Z",
      () => rows,
    );
    expect(recent.map((f) => f.line)).toEqual([3, 4, 5]);
  });
  it("gives a trailing untimestamped line the previous time, so it is not rereported", () => {
    const rows = [JSON.stringify({ timestamp: "2026-01-01T00:00:00Z" }), "trailing"];
    expect(filterSince([at(2)], "2026-01-15T00:00:00Z", () => rows)).toEqual([]);
  });
  it("keeps a finding in a file with no timestamps at all", () => {
    const out = filterSince([at(1)], "2026-01-15T00:00:00Z", () => ["a", "b"]);
    expect(out.map((f) => f.timestamp)).toEqual([null]);
  });
  it("records the line type and where the value came from", () => {
    const use = (id: string, name: string, input: string) => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name, input: { c: input } }] },
    });
    const result = (id: string, content: string) => ({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
    });
    const rows = [
      use("t1", "Bash", "echo VAL1"),
      result("t1", "VAL2"),
      use("t2", "Read", "VAL3"),
      result("t2", "VAL4"),
      result("t9", "VAL5"),
      { type: "user", message: { content: "VAL6" } },
      { type: "api-request", body: "VAL7" },
      { type: "summary", summary: "VAL8" },
      { type: "assistant", message: { content: [{ type: "text", text: "VAL9" }] } },
    ].map((r) => JSON.stringify(r));
    rows.push("VAL10 not json");
    const found = filterSince(
      rows.map((_, i) => ({ ...at(i + 1), value: `VAL${i + 1}` })),
      undefined,
      () => rows,
    );
    expect(found.map((f) => f.source)).toEqual([
      "command",
      "command output",
      "tool input",
      "file read",
      "tool output",
      "message",
      "request log",
      "other",
      "message",
      "unknown",
    ]);
    expect(found[6]?.lineType).toBe("api-request");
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

describe("groupByRule keys", () => {
  const value = ["gh", "p_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join("");
  const other = ["gh", "p_", "Zk4Qm9Tn2Vx7Rb5Wc8Ld3Pf6Hs1Jg0Ya4Ue"].join("");
  const f = (file: string, line: number, v: string, ts: string | null = null) => ({
    rule: "github-pat",
    file,
    line,
    sessionId: file,
    value: v,
    source: "message" as const,
    timestamp: ts,
  });

  it("reports one key found in many places once, two keys as two", () => {
    const [g] = groupByRule([
      f("a", 1, value, "2026-01-01T00:00:00Z"),
      f("a", 1, value, "2026-01-01T00:00:00Z"),
      f("b", 2, `${value}\\n`, "2026-02-01T00:00:00Z"),
      f("c", 3, value),
      f("d", 4, other, "2026-03-01T00:00:00Z"),
    ]);
    expect(g?.keys.map((k) => [k.last4, k.count, k.example])).toEqual([
      [other.slice(-4), 1, "d:4"],
      [value.slice(-4), 3, "b:2"],
    ]);
    expect(g?.keys[0]?.kind).toBe("GitHub personal access token");
    expect(g?.keys[0]?.source).toBe("message");
    expect(JSON.stringify(g)).not.toContain(value);
    expect(JSON.stringify(g)).not.toContain(value.slice(4));
  });

  it("shows no characters of a short value, and keeps short values apart", () => {
    const [g] = groupByRule([f("a", 1, "Q7w2E9r4T1"), f("b", 1, "Lm2PzK8sVn")]);
    expect(g?.keys).toHaveLength(2);
    for (const k of g?.keys ?? []) {
      expect(k.last4).toBeUndefined();
      expect(k.fingerprint).toBeUndefined();
    }
  });
});
