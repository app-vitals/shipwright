import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CLI = join(import.meta.dir, "pattern-check-ci.ts");
const PATTERN = `id: no-seed
kind: enforce
description: no seeded symbol
detector:
  type: forbidden-pattern
  pattern: 'seeded\\('
paths: ["src/**/*.ts"]
severity: low
route: auto
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Run the CLI on a temp repo holding one pattern plus `files`. */
function run(files: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), "pattern-check-ci-"));
  dirs.push(d);
  const all = { ".shipwright/patterns/no-seed.yml": PATTERN, ...files };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), body);
  }
  const r = Bun.spawnSync(["bun", CLI, "--repo", d], { stdout: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString() };
}

describe("pattern-check-ci CLI", () => {
  it("exits 0 with no annotations on a clean repo", () => {
    const { code, out } = run({ "src/a.ts": "export const a = 1;\n" });
    expect(code).toBe(0);
    expect(out).not.toContain("::error");
  });

  it("exits 0 and does not annotate a candidate hit, but counts it", () => {
    const { code, out } = run({
      ".shipwright/patterns/maybe-seed.yml": PATTERN.replace(
        "id: no-seed",
        "id: maybe-seed",
      )
        .replace("kind: enforce", "kind: candidate")
        .replace("'seeded", "'planted"),
      "src/a.ts": "planted();\n",
    });
    expect(code).toBe(0);
    expect(out).not.toContain("::error");
    expect(out).toContain("1 candidate(s)");
  });

  it("exits 1 and annotates a seeded new violation", () => {
    const { code, out } = run({ "src/a.ts": "seeded();\n" });
    expect(code).toBe(1);
    expect(out).toContain("::error file=src/a.ts,line=1,title=no-seed::");
  });

  it("exits 1 and annotates a stale baseline entry", () => {
    const { code, out } = run({
      "src/a.ts": "export const a = 1;\n",
      ".shipwright/patterns/baselines/no-seed.json": JSON.stringify({
        version: 1,
        entries: [{ file: "src/a.ts", snippet: "seeded();" }],
      }),
    });
    expect(code).toBe(1);
    expect(out).toContain("::error file=src/a.ts,title=no-seed::Stale");
  });

  it("exits 1 and annotates a stale pattern exemption", () => {
    const { code, out } = run({
      "src/a.ts": "export const a = 1;\n",
      ".shipwright/suppressions.yml": `patternExemptions:
  - pattern: no-seed
    file: src/a.ts
    snippet: seeded();
    status: false_positive
    reason: Reviewed
    addedBy: dave
    date: 2026-01-01
`,
    });
    expect(code).toBe(1);
    expect(out).toContain(
      "::error file=.shipwright/suppressions.yml,title=no-seed::Stale pattern exemption",
    );
  });

  it("exits 2 and annotates an invalid pattern exemption", () => {
    const { code, out } = run({
      ".shipwright/suppressions.yml": "patternExemptions:\n  - {}\n",
    });
    expect(code).toBe(2);
    expect(out).toContain(
      "::error title=pattern-check::.shipwright/suppressions.yml: patternExemptions[0]",
    );
  });

  it("exits 2 and annotates a pattern load error", () => {
    const { code, out } = run({
      ".shipwright/patterns/no-seed.yml": "id: no-seed\n",
    });
    expect(code).toBe(2);
    expect(out).toContain("::error title=pattern-check::");
  });
});

describe("pattern-check-ci config schemas", () => {
  it("exits 1 and annotates an invalid config file", () => {
    const { code, out } = run({ ".shipwright/branches.json": "[]" });
    expect(code).toBe(1);
    expect(out).toContain(
      "::error file=.shipwright/branches.json,title=config-schema::Invalid config",
    );
  });
});
