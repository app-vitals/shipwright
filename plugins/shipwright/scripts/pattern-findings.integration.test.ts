import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mapPatternFindings } from "./pattern-findings.ts";

const CHECK = join(import.meta.dir, "pattern-check.ts");
const dirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "pattern-findings-"));
  dirs.push(d);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), body);
  }
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const pattern = (id: string, extra = "") => `id: ${id}
kind: enforce
description: no eval
detector:
  type: forbidden-pattern
  pattern: "eval\\\\("
paths: ["src/**"]
${extra}`;

/** The mapping over a fixture's own patterns, without the plugin defaults. */
function check(repo: string) {
  const r = Bun.spawnSync(
    ["bun", CHECK, "--repo", repo, "--metrics", "--no-defaults"],
    { stdout: "pipe" },
  );
  return JSON.parse(r.stdout.toString());
}

describe("pattern-findings mapping", () => {
  it("emits one finding per pattern with violations, severity from the pattern", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": pattern(
        "no-eval",
        "severity: critical\nprinciple: dead_code\nroute: auto\n",
      ),
      ".shipwright/patterns/clean.yml": pattern("clean").replace(
        'pattern: "eval',
        'pattern: "zzz',
      ),
      "src/a.ts": "eval(a);\neval(b);\n",
      "src/b.ts": "eval(c);\n",
      ".shipwright/patterns/baselines/no-eval.json": JSON.stringify({
        version: 1,
        entries: [{ file: "src/b.ts", snippet: "eval(c);" }],
      }),
    });
    const out = mapPatternFindings(check(repo));
    expect(out.findings).toHaveLength(1);
    const f = out.findings[0];
    expect(f.ruleId).toBe("pattern:no-eval");
    expect(f.severity).toBe("high");
    expect(f.counts).toEqual({ new: 2, known: 1, stale: 0 });
    expect(f.symbol).toBe("no-eval");
    expect(f.route).toBe("auto");
  });

  it("defaults the route to review when the pattern declares none", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": pattern("no-eval"),
      "src/a.ts": "eval(a);\n",
    });
    const out = mapPatternFindings(check(repo));
    expect(out.findings[0].route).toBe("review");
  });

  it("reports linked principles so their LLM detection is skipped", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": pattern(
        "no-eval",
        "principle: dead_code\n",
      ),
      "src/a.ts": "const x = 1;\n",
    });
    const out = mapPatternFindings(check(repo));
    expect(out.linkedPrinciples).toEqual(["dead_code"]);
    expect(out.findings).toEqual([]);
  });

  it("links a candidate pattern's principle too, but makes no finding of its hits", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": pattern(
        "no-eval",
        "principle: dead_code\n",
      ).replace("kind: enforce", "kind: candidate"),
      "src/a.ts": "eval(a);\n",
    });
    const out = mapPatternFindings(check(repo));
    expect(out.linkedPrinciples).toEqual(["dead_code"]);
    expect(out.findings).toEqual([]);
  });

  it("records per-pattern baseline size in metrics", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": pattern("no-eval"),
      "src/a.ts": "eval(a);\n",
      ".shipwright/patterns/baselines/no-eval.json": JSON.stringify({
        version: 1,
        entries: [{ file: "src/a.ts", snippet: "eval(a);" }],
      }),
    });
    const out = mapPatternFindings(check(repo));
    expect(out.metrics).toEqual({
      "patternBaseline.no-eval": 1,
      patternBaselineTotal: 1,
    });
    // Run-record metrics must all be finite numbers (task-store validateMetrics).
    for (const v of Object.values(out.metrics)) {
      expect(typeof v).toBe("number");
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  it("records no baseline total when pattern-check could not load the patterns", () => {
    // Exit 2 prints {error, errors}. A 0 here would make the next good run
    // read as baseline growth in the readiness trend.
    const out = mapPatternFindings({
      error: "invalid patterns",
      errors: ["bad.yml: id: required"],
    } as Parameters<typeof mapPatternFindings>[0]);
    expect(out.metrics).toEqual({});
    expect(out.findings).toEqual([]);
  });

  it("carries the baseline path and every location, without matched content", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": pattern("no-eval"),
      "src/a.ts": "const x = 1;\neval(alpha);\n",
      "src/b.ts": "eval(beta);\n",
      ".shipwright/patterns/baselines/no-eval.json": JSON.stringify({
        version: 1,
        entries: [
          { file: "src/b.ts", snippet: "eval(beta);" },
          { file: "src/c.ts", snippet: "eval(gamma);" },
        ],
      }),
    });
    const [f] = mapPatternFindings(check(repo)).findings;
    expect(f.baseline).toBe(".shipwright/patterns/baselines/no-eval.json");
    expect(f.locations).toEqual([
      { file: "src/a.ts", line: 2, state: "new" },
      { file: "src/b.ts", line: 1, state: "known" },
      { file: "src/c.ts", state: "stale" },
    ]);
    expect(JSON.stringify(f)).not.toContain("eval(");
  });
});
