import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CLI = join(import.meta.dir, "pattern-check.ts");
const dirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "pattern-check-"));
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

function run(args: string[]) {
  const r = Bun.spawnSync(["bun", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = r.stdout.toString();
  return { code: r.exitCode, json: text ? JSON.parse(text) : null };
}

const PATTERN = `id: no-eval
kind: enforce
description: no eval
detector:
  type: forbidden-pattern
  pattern: "eval\\\\("
paths: ["src/**/*.ts"]
severity: high
route: auto
`;
const BASELINE = ".shipwright/patterns/baselines/no-eval.json";
const baseline = (entries: { file: string; snippet: string }[]) =>
  JSON.stringify({ version: 1, entries });

describe("pattern-check CLI", () => {
  it("reports new, known and stale and exits 1", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      "src/a.ts": "eval(1);\n",
      "src/b.ts": "eval(2);\n",
      [BASELINE]: baseline([
        { file: "src/a.ts", snippet: "eval(1);" },
        { file: "src/gone.ts", snippet: "eval(9);" },
      ]),
    });
    const { code, json } = run(["--repo", repo]);
    expect(code).toBe(1);
    expect(json.patternsDeclared).toBe(1);
    const p = json.patterns[0];
    expect(p.id).toBe("no-eval");
    expect(p.severity).toBe("high");
    expect(p.route).toBe("auto");
    expect(p.new.map((v: { file: string }) => v.file)).toEqual(["src/b.ts"]);
    expect(p.known.map((v: { file: string }) => v.file)).toEqual(["src/a.ts"]);
    expect(p.stale).toEqual([{ file: "src/gone.ts", snippet: "eval(9);" }]);
    expect(json.totals).toEqual({ new: 1, known: 1, stale: 1 });
    expect(json.metrics).toBeUndefined();
  });

  it("exits 0 when everything is baselined", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      "src/a.ts": "eval(1);\n",
      [BASELINE]: baseline([{ file: "src/a.ts", snippet: "eval(1);" }]),
    });
    const { code, json } = run(["--repo", repo]);
    expect(code).toBe(0);
    expect(json.totals).toEqual({ new: 0, known: 1, stale: 0 });
  });

  it("states patternsDeclared 0 when no patterns exist", () => {
    const { code, json } = run(["--repo", fixture({ "src/a.ts": "x\n" })]);
    expect(code).toBe(0);
    expect(json.patternsDeclared).toBe(0);
    expect(json.patterns).toEqual([]);
  });

  it("skips exemplar patterns", () => {
    const repo = fixture({
      ".shipwright/patterns/ex.yml": PATTERN.replace("no-eval", "ex").replace(
        "enforce",
        "exemplar",
      ),
      "src/a.ts": "eval(1);\n",
    });
    const { code, json } = run(["--repo", repo]);
    expect(code).toBe(0);
    expect(json.patternsDeclared).toBe(0);
  });

  it("runs structural detectors", () => {
    const repo = fixture({
      ".shipwright/patterns/home.yml": `id: one-home
kind: enforce
description: x
detector:
  type: single-home
  symbol: Widget
  home: src/home.ts
paths: ["src/**/*.ts"]
`,
      "src/home.ts": "export class Widget {}\n",
      "src/other.ts": "export class Widget {}\n",
    });
    const { code, json } = run(["--repo", repo]);
    expect(code).toBe(1);
    expect(json.patterns[0].counts.new).toBe(1);
  });

  it("exits 2 with errors on an invalid pattern", () => {
    const repo = fixture({
      ".shipwright/patterns/bad.yml": "id: bad\nkind: nope\n",
    });
    const { code, json } = run(["--repo", repo]);
    expect(code).toBe(2);
    expect(json.error).toBeTruthy();
    expect(json.errors.length).toBeGreaterThan(0);
  });

  it("exits 2 on an unknown flag", () => {
    const { code, json } = run(["--bogus"]);
    expect(code).toBe(2);
    expect(json.errors[0]).toContain("--bogus");
  });

  it("--metrics adds baseline sizes and totals", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      "src/a.ts": "eval(1);\n",
      [BASELINE]: baseline([
        { file: "src/a.ts", snippet: "eval(1);" },
        { file: "src/gone.ts", snippet: "eval(9);" },
      ]),
    });
    const { code, json } = run(["--repo", repo, "--metrics"]);
    expect(code).toBe(1); // stale-only: new 0, known 1, stale 1
    expect(json.metrics.patterns).toEqual([
      { id: "no-eval", baselineSize: 2, new: 0, known: 1, stale: 1 },
    ]);
    expect(json.metrics.totals).toEqual({
      baselineSize: 2,
      new: 0,
      known: 1,
      stale: 1,
    });
  });

  it("--update-baseline removes stale entries and never adds", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      "src/a.ts": "eval(1);\n",
      "src/b.ts": "eval(2);\n",
      [BASELINE]: baseline([
        { file: "src/a.ts", snippet: "eval(1);" },
        { file: "src/gone.ts", snippet: "eval(9);" },
      ]),
    });
    const { code, json } = run(["--repo", repo, "--update-baseline"]);
    expect(json.patterns[0].removed).toEqual([
      { file: "src/gone.ts", snippet: "eval(9);" },
    ]);
    expect(code).toBe(1); // b.ts is still new
    const file = JSON.parse(readFileSync(join(repo, BASELINE), "utf8"));
    expect(file.entries).toEqual([{ file: "src/a.ts", snippet: "eval(1);" }]);
  });

  it("--update-baseline exits 0 once a stale-only baseline is cleaned", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      "src/a.ts": "eval(1);\n",
      [BASELINE]: baseline([
        { file: "src/a.ts", snippet: "eval(1);" },
        { file: "src/gone.ts", snippet: "eval(9);" },
      ]),
    });
    const { code, json } = run(["--repo", repo, "--update-baseline"]);
    expect(code).toBe(0);
    expect(json.patterns[0].stale).toEqual([]);
    expect(json.totals).toEqual({ new: 0, known: 1, stale: 0 });
  });

  it("--init-baseline creates missing baselines and skips existing ones", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      "src/a.ts": "eval(1);\n",
    });
    const first = run(["--repo", repo, "--init-baseline"]);
    expect(first.code).toBe(0);
    expect(first.json.totals).toEqual({ new: 0, known: 1, stale: 0 });
    expect(first.json.init).toEqual({ created: ["no-eval"], skipped: [] });
    const second = run(["--repo", repo, "--init-baseline"]);
    expect(second.code).toBe(0);
    expect(second.json.init).toEqual({ created: [], skipped: ["no-eval"] });
  });

  it("--init-baseline inits a new pattern without touching a baselined one", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      ".shipwright/patterns/no-fn.yml": PATTERN.replace(
        "id: no-eval",
        "id: no-fn",
      ).replace("eval", "Function"),
      "src/a.ts": "eval(1);\nFunction(2);\n",
      [BASELINE]: baseline([]),
    });
    const { code, json } = run(["--repo", repo, "--init-baseline"]);
    expect(json.init).toEqual({ created: ["no-fn"], skipped: ["no-eval"] });
    expect(
      JSON.parse(readFileSync(join(repo, BASELINE), "utf8")).entries,
    ).toEqual([]);
    const fn = JSON.parse(
      readFileSync(
        join(repo, ".shipwright/patterns/baselines/no-fn.json"),
        "utf8",
      ),
    );
    expect(fn.entries).toHaveLength(1);
    expect(code).toBe(1); // no-eval's eval(1) is still new
  });
});
