import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "./pattern-check.ts";
import { PLUGIN_DEFAULTS_DIR } from "./patterns.ts";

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

function cli(args: string[], env?: Record<string, string | undefined>) {
  const r = Bun.spawnSync(["bun", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: env ?? { ...process.env },
  });
  const text = r.stdout.toString();
  return { code: r.exitCode, json: text ? JSON.parse(text) : null };
}

/** The runner over a fixture's own patterns, without the plugin defaults. */
const run = (args: string[], env?: Record<string, string | undefined>) =>
  cli(["--no-defaults", ...args], env);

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
    expect(json.totals).toEqual({
      new: 1,
      known: 1,
      stale: 1,
      exempted: 0,
      staleExemptions: 0,
      candidates: 0,
    });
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
    expect(json.totals).toEqual({
      new: 0,
      known: 1,
      stale: 0,
      exempted: 0,
      staleExemptions: 0,
      candidates: 0,
    });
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
    // The review gate approves without hits on this flag.
    expect(json.loadError).toBe(true);
  });

  it("sets loadError on invalid suppressions", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      ".shipwright/suppressions.yml": "patternExemptions: nope\n",
    });
    const { code, json } = run(["--repo", repo]);
    expect(code).toBe(2);
    expect(json.error).toBe("invalid suppressions");
    expect(json.loadError).toBe(true);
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
    expect(json.totals).toEqual({
      new: 0,
      known: 1,
      stale: 0,
      exempted: 0,
      staleExemptions: 0,
      candidates: 0,
    });
  });

  it("--init-baseline creates missing baselines and skips existing ones", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      "src/a.ts": "eval(1);\n",
    });
    const first = run(["--repo", repo, "--init-baseline"]);
    expect(first.code).toBe(0);
    expect(first.json.totals).toEqual({
      new: 0,
      known: 1,
      stale: 0,
      exempted: 0,
      staleExemptions: 0,
      candidates: 0,
    });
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

const CANDIDATE = PATTERN.replace("id: no-eval", "id: maybe-eval")
  .replace("kind: enforce", "kind: candidate")
  .replace('pattern: "eval', 'pattern: "Function');
const CANDIDATE_BASELINE = ".shipwright/patterns/baselines/maybe-eval.json";

describe("pattern-check candidate patterns", () => {
  it("lists candidate hits apart and exits 0 on them alone", () => {
    const repo = fixture({
      ".shipwright/patterns/maybe-eval.yml": CANDIDATE,
      "src/a.ts": "Function(1);\nFunction(2);\n",
    });
    const { code, json } = run(["--repo", repo, "--metrics"]);
    expect(code).toBe(0);
    expect(json.patternsDeclared).toBe(0);
    expect(json.patterns).toEqual([]);
    expect(json.candidates).toEqual([
      {
        id: "maybe-eval",
        severity: "high",
        route: "auto",
        hits: [
          {
            patternId: "maybe-eval",
            file: "src/a.ts",
            line: 1,
            snippet: "Function(1);",
          },
          {
            patternId: "maybe-eval",
            file: "src/a.ts",
            line: 2,
            snippet: "Function(2);",
          },
        ],
        exempted: 0,
      },
    ]);
    expect(json.totals).toEqual({
      new: 0,
      known: 0,
      stale: 0,
      exempted: 0,
      staleExemptions: 0,
      candidates: 2,
    });
    expect(json.metrics.patterns).toEqual([]);
  });

  it("does not change the exit status of an enforced violation", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      ".shipwright/patterns/maybe-eval.yml": CANDIDATE,
      "src/a.ts": "eval(1);\nFunction(2);\n",
    });
    const { code, json } = run(["--repo", repo]);
    expect(code).toBe(1);
    expect(json.patternsDeclared).toBe(1);
    expect(json.totals.new).toBe(1);
    expect(json.totals.candidates).toBe(1);
  });

  it("never reads, creates or updates a baseline for a candidate", () => {
    const old = baseline([{ file: "src/gone.ts", snippet: "Function(9);" }]);
    const repo = fixture({
      ".shipwright/patterns/maybe-eval.yml": CANDIDATE,
      "src/a.ts": "Function(1);\n",
      // A leftover baseline from when the pattern was enforced is inert.
      [CANDIDATE_BASELINE]: old,
    });
    const plain = run(["--repo", repo]);
    expect(plain.code).toBe(0);
    expect(plain.json.totals.stale).toBe(0);
    expect(plain.json.candidates[0].hits).toHaveLength(1);
    for (const flag of ["--update-baseline", "--init-baseline"]) {
      const r = run(["--repo", repo, flag]);
      expect(r.code).toBe(0);
      expect(readFileSync(join(repo, CANDIDATE_BASELINE), "utf8")).toBe(old);
    }
    const fresh = fixture({
      ".shipwright/patterns/maybe-eval.yml": CANDIDATE,
      "src/a.ts": "Function(1);\n",
    });
    expect(run(["--repo", fresh, "--init-baseline"]).json.init).toEqual({
      created: [],
      skipped: [],
    });
    expect(
      readdirSync(join(fresh, ".shipwright/patterns")).includes("baselines"),
    ).toBe(false);
  });

  it("lists an inapplicable candidate under notApplicable", () => {
    const repo = fixture({
      ".shipwright/patterns/maybe-eval.yml": `${CANDIDATE}applies_when: ["lib/**"]\n`,
      "src/a.ts": "Function(1);\n",
    });
    const { code, json } = run(["--repo", repo]);
    expect(code).toBe(0);
    expect(json.notApplicable).toEqual(["maybe-eval"]);
    expect(json.candidates).toEqual([]);
  });

  it("with --base, lists only the hits the change introduced", () => {
    const repo = gitFixture({
      ".shipwright/patterns/maybe-eval.yml": CANDIDATE,
      "src/a.ts": "Function(1);\n",
    });
    write(repo, "src/a.ts", "Function(1);\nFunction(1);\n");
    write(repo, "src/b.ts", "Function(2);\n");
    const { code, json } = run(["--repo", repo, "--base", "HEAD"]);
    expect(code).toBe(0);
    expect(places(json.candidates[0].hits)).toEqual([
      "src/a.ts:2",
      "src/b.ts:1",
    ]);
    expect(json.totals.candidates).toBe(2);
  });
});

/** The environment without GIT_* so a git hook cannot redirect the fixtures. */
const cleanEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      // Keep the two that hide the global and system git config.
      ([k]) => !/^GIT_(?!CONFIG_(GLOBAL|NOSYSTEM)$)/.test(k),
    ),
  );

function git(repo: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: cleanEnv(),
  });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
  return r.stdout.toString();
}

/** A temp git repo with `files` (plus the no-eval pattern) committed. */
function gitFixture(files: Record<string, string>): string {
  const d = fixture({ ".shipwright/patterns/no-eval.yml": PATTERN, ...files });
  git(d, "init", "-q");
  git(d, "config", "user.name", "Test User");
  git(d, "config", "user.email", "test@example.com");
  git(d, "config", "commit.gpgsign", "false");
  git(d, "config", "core.hooksPath", "/dev/null");
  git(d, "add", ".");
  git(d, "commit", "-q", "-m", "base");
  return d;
}

function write(repo: string, rel: string, body: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), body);
}

const places = (list: { file: string; line: number }[]) =>
  list.map((v) => `${v.file}:${v.line}`);

describe("pattern-check --base", () => {
  it("does not report a violation that already existed at the base", () => {
    const repo = gitFixture({
      "src/a.ts": "eval(1);\n",
      // export-ignore would drop the file from `git archive`.
      ".gitattributes": "src/a.ts export-ignore\n",
    });
    write(repo, "src/a.ts", "const moved = 1;\neval(1);\n");
    const { code, json } = run(["--repo", repo, "--base", "HEAD"]);
    expect(json.patterns[0].new).toEqual([]);
    expect(json.totals).toEqual({
      new: 0,
      known: 0,
      stale: 0,
      exempted: 0,
      staleExemptions: 0,
      candidates: 0,
    });
    expect(code).toBe(0);
  });

  it("reports violations introduced by commits, edits and untracked files", () => {
    const repo = gitFixture({ "src/a.ts": "eval(1);\n" });
    const base = git(repo, "rev-parse", "HEAD").trim();
    write(repo, "src/b.ts", "eval(2);\n");
    git(repo, "add", "src/b.ts");
    git(repo, "commit", "-q", "-m", "change");
    write(repo, "src/a.ts", "eval(1);\neval(3);\n");
    write(repo, "src/c.ts", "eval(4);\n");
    const { code, json } = run(["--repo", repo, "--base", base]);
    expect(places(json.patterns[0].new)).toEqual([
      "src/a.ts:2",
      "src/b.ts:1",
      "src/c.ts:1",
    ]);
    expect(json.totals.new).toBe(3);
    expect(code).toBe(1);
  });

  it("reports a second identical violation added by the change", () => {
    const repo = gitFixture({ "src/a.ts": "eval(1);\n" });
    write(repo, "src/a.ts", "eval(1);\neval(1);\n");
    const { code, json } = run(["--repo", repo, "--base", "HEAD", "--metrics"]);
    expect(json.patterns[0].counts).toEqual({ new: 1, known: 0, stale: 0 });
    expect(json.metrics.totals.new).toBe(1);
    expect(code).toBe(1);
  });

  it("reports a duplicate of a baselined violation added by the change", () => {
    const repo = gitFixture({
      "src/a.ts": "eval(1);\n",
      [BASELINE]: baseline([{ file: "src/a.ts", snippet: "eval(1);" }]),
    });
    write(repo, "src/a.ts", "eval(1);\neval(1);\n");
    const { code, json } = run(["--repo", repo, "--base", "HEAD"]);
    expect(json.patterns[0].counts).toEqual({ new: 1, known: 1, stale: 0 });
    expect(code).toBe(1);
  });

  it("names every copy in the file of an introduced line, only with --base", () => {
    const repo = gitFixture({
      ".shipwright/patterns/maybe-eval.yml": CANDIDATE.replace(
        "Function",
        "eval",
      ),
      "src/a.ts": "eval(1);\n",
      [BASELINE]: baseline([{ file: "src/a.ts", snippet: "eval(1);" }]),
    });
    write(repo, "src/a.ts", "eval(1);\neval(2);\neval(1);\n");
    const { json } = run(["--repo", repo, "--base", "HEAD"]);
    for (const hits of [json.patterns[0].new, json.candidates[0].hits])
      expect(
        hits
          .map((h: { snippet: string; lines: number[] }) => [
            h.snippet,
            h.lines,
          ])
          .sort(),
      ).toEqual([
        ["eval(1);", [1, 3]],
        ["eval(2);", [2]],
      ]);
    const full = run(["--repo", repo]).json;
    expect(full.candidates[0].hits[0]).not.toHaveProperty("lines");
  });

  it("does not report a violation in a git-ignored file", () => {
    const repo = gitFixture({
      "src/a.ts": "x\n",
      ".gitignore": "src/out/\nsrc/local.ts\n",
    });
    write(repo, "src/out/built.ts", "eval(1);\n");
    write(repo, "src/local.ts", "eval(2);\n");
    write(repo, "src/b.ts", "eval(3);\n");
    const { json } = run(["--repo", repo, "--base", "HEAD"]);
    expect(places(json.patterns[0].new)).toEqual(["src/b.ts:1"]);
    expect(run(["--repo", repo]).json.totals.new).toBe(3);
  });

  it("leaves known, stale and --update-baseline unchanged", () => {
    const repo = gitFixture({
      "src/a.ts": "eval(1);\n",
      "src/b.ts": "eval(2);\n",
      [BASELINE]: baseline([
        { file: "src/a.ts", snippet: "eval(1);" },
        { file: "src/gone.ts", snippet: "eval(9);" },
      ]),
    });
    const args = ["--repo", repo, "--base", "HEAD"];
    const before = run(args);
    expect(before.json.totals).toEqual({
      new: 0,
      known: 1,
      stale: 1,
      exempted: 0,
      staleExemptions: 0,
      candidates: 0,
    });
    expect(before.code).toBe(1);
    const updated = run([...args, "--update-baseline"]);
    expect(updated.code).toBe(0);
    expect(
      JSON.parse(readFileSync(join(repo, BASELINE), "utf8")).entries,
    ).toEqual([{ file: "src/a.ts", snippet: "eval(1);" }]);
  });

  it("checks the base tree with the working tree's patterns", () => {
    const repo = gitFixture({ "src/a.ts": "Function(1);\n" });
    write(
      repo,
      ".shipwright/patterns/no-eval.yml",
      PATTERN.replace("eval\\\\(", "Function\\\\("),
    );
    const { code, json } = run(["--repo", repo, "--base", "HEAD"]);
    expect(json.patterns[0].new).toEqual([]);
    expect(code).toBe(0);
  });

  it("honours --repo pointing at a subdirectory", () => {
    const root = gitFixture({ "pkg/src/a.ts": "eval(1);\n" });
    write(root, "pkg/.shipwright/patterns/no-eval.yml", PATTERN);
    write(root, "pkg/src/b.ts", "eval(2);\n");
    const sub = run(["--repo", join(root, "pkg"), "--base", "HEAD"]);
    expect(places(sub.json.patterns[0].new)).toEqual(["src/b.ts:1"]);
    expect(sub.code).toBe(1);

    write(root, "later/.shipwright/patterns/no-eval.yml", PATTERN);
    write(root, "later/src/a.ts", "eval(1);\n");
    const added = run(["--repo", join(root, "later"), "--base", "HEAD"]);
    expect(places(added.json.patterns[0].new)).toEqual(["src/a.ts:1"]);
  });

  it("leaves the repository alone and removes its temp directory", () => {
    const repo = gitFixture({ "src/a.ts": "eval(1);\n" });
    write(repo, "src/a.ts", "eval(2);\n");
    write(repo, "src/staged.ts", "x\n");
    git(repo, "add", "src/staged.ts");
    const state = () => [
      git(repo, "status", "--porcelain"),
      git(repo, "ls-files", "--stage"),
      git(repo, "worktree", "list"),
    ];
    const before = state();
    const tmp = fixture({});
    const { code } = run(["--repo", repo, "--base", "HEAD"], {
      ...cleanEnv(),
      TMPDIR: tmp,
    });
    expect(code).toBe(1);
    expect(state()).toEqual(before);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("ignores an inherited GIT_DIR and GIT_WORK_TREE", () => {
    const repo = gitFixture({ "src/a.ts": "eval(1);\n" });
    const other = gitFixture({ "src/a.ts": "x\n" });
    const { code, json } = run(["--repo", repo, "--base", "HEAD"], {
      ...cleanEnv(),
      GIT_DIR: join(other, ".git"),
      GIT_WORK_TREE: other,
    });
    expect(json.totals.new).toBe(0);
    expect(code).toBe(0);
  });

  it("exits 2 naming a base ref that does not resolve", () => {
    const repo = gitFixture({ "src/a.ts": "eval(1);\n" });
    for (const ref of ["no-such-ref", "HEAD:src/a.ts", "-h"]) {
      const { code, json } = run(["--repo", repo, "--base", ref]);
      expect(code).toBe(2);
      expect(json.error).toContain(`--base ${ref}`);
      expect(json.errors).toEqual([json.error]);
      expect(json.patterns).toBeUndefined();
      // Not a config problem: the review gate must refuse this run.
      expect(json).not.toHaveProperty("loadError");
    }
  });

  it("exits 2 when --repo is not a git repository", () => {
    const repo = fixture({ "src/a.ts": "x\n" });
    const { code, json } = run(["--repo", repo, "--base", "HEAD"], {
      ...cleanEnv(),
      GIT_CEILING_DIRECTORIES: dirname(repo),
    });
    expect(code).toBe(2);
    expect(json.error).toContain("--base HEAD");
  });

  it("exits 2 when --base has no value", () => {
    for (const args of [["--base"], ["--base", "--metrics"]]) {
      const { code, json } = run(args);
      expect(code).toBe(2);
      expect(json.error).toBe("--base requires a value");
    }
  });
});

/** Extends a default, so it loads only when the defaults do. */
const EXTENDS_DEFAULT = `id: compare
extends: shipwright/constant-time-secrets
detector:
  allow: [pageToken]
`;
const COMPARE_SOURCE =
  "export const f = (token: string, x: string) => token === x;\n";

describe("pattern-check default patterns", () => {
  const extending = () =>
    fixture({
      ".shipwright/patterns/compare.yml": EXTENDS_DEFAULT,
      // A path the default's applies_when matches.
      "src/middleware/a.ts": COMPARE_SOURCE,
    });

  it("loads a pattern that extends a default with no flags", () => {
    const { code, json } = cli(["--repo", extending()]);
    expect(json.errors).toBeUndefined();
    // constant-time-secrets is a candidate default; the override inherits that.
    expect(code).toBe(0);
    const p = json.candidates.find((x: { id: string }) => x.id === "compare");
    expect(p.hits).toHaveLength(1);
  });

  it("--no-defaults on it exits 2 with the unknown-default error", () => {
    const { code, json } = cli(["--repo", extending(), "--no-defaults"]);
    expect(code).toBe(2);
    expect(json.errors.join("\n")).toContain(
      "extends: unknown default shipwright/constant-time-secrets",
    );
  });

  it("gives a repo with no patterns the defaults, and none with --no-defaults", () => {
    const repo = fixture({ "src/a.ts": "x\n" });
    const withDefaults = cli(["--repo", repo]);
    expect(withDefaults.code).toBe(0);
    const kinds = readdirSync(PLUGIN_DEFAULTS_DIR)
      .filter((f) => f.endsWith(".yml"))
      .map((f) => readFileSync(join(PLUGIN_DEFAULTS_DIR, f), "utf8"));
    expect(withDefaults.json.patternsDeclared).toBe(
      kinds.filter((y) => y.includes("\nkind: enforce\n")).length,
    );
    expect(
      withDefaults.json.notApplicable.length +
        withDefaults.json.patterns.length +
        withDefaults.json.candidates.length,
    ).toBe(kinds.length);
    const none = cli(["--repo", repo, "--no-defaults"]);
    expect(none.code).toBe(0);
    expect(none.json.patternsDeclared).toBe(0);
    expect(none.json.patterns).toEqual([]);
  });

  it("--init-baseline --no-defaults creates no baseline for a default", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": PATTERN,
      "src/a.ts": "eval(1);\n",
    });
    const { json } = cli(["--repo", repo, "--init-baseline", "--no-defaults"]);
    expect(json.init).toEqual({ created: ["no-eval"], skipped: [] });
    expect(readdirSync(join(repo, ".shipwright/patterns/baselines"))).toEqual([
      "no-eval.json",
    ]);
  });

  it("parseArgs defaults to the bundled patterns unless told otherwise", () => {
    expect(parseArgs([]).defaults).toBe(PLUGIN_DEFAULTS_DIR);
    expect(parseArgs(["--defaults", "/tmp/d"]).defaults).toBe("/tmp/d");
    expect(parseArgs(["--no-defaults"]).defaults).toBeUndefined();
  });

  it("exits 2 when --defaults and --no-defaults are combined", () => {
    for (const args of [
      ["--defaults", PLUGIN_DEFAULTS_DIR, "--no-defaults"],
      ["--no-defaults", "--defaults", PLUGIN_DEFAULTS_DIR],
    ]) {
      const { code, json } = cli(args);
      expect(code).toBe(2);
      expect(json.error).toBe("--defaults and --no-defaults are exclusive");
    }
  });
});

const SWEEP_CONTRACT = `version: 1
auth:
  sweep_tests:
    - "test/**/auth-sweep.test.ts"
`;

describe("pattern-check route rule and route sweep tests", () => {
  const RULE = "shipwright/default-deny-routes";
  const route = (path: string) =>
    `const router = new Hono();\nrouter.post("${path}", handler);\n`;
  const SOURCES = {
    "src/routes/items.ts": route("/items"),
    // Deliberately unprotected, and no sweep names it.
    "src/routes/admin.ts": route("/admin/reset"),
    // At the root: the sweep's `app` variable must not name it.
    "app.ts": route("/debug"),
    "test/auth-sweep.test.ts":
      'import "../src/routes/items";\nconst app = buildApp();\n',
  };
  const ALL = ["app.ts", "src/routes/admin.ts", "src/routes/items.ts"];
  const hits = (json: {
    patterns: { id: string; new: { file: string }[] }[];
  }) => json.patterns.find((p) => p.id === RULE)?.new.map((v) => v.file);

  it("does not report a covered file and still reports uncovered ones", () => {
    const repo = fixture({
      ...SOURCES,
      ".shipwright/security.yml": SWEEP_CONTRACT,
    });
    const { code, json } = cli(["--repo", repo]);
    expect(hits(json)).toEqual(["app.ts", "src/routes/admin.ts"]);
    expect(code).toBe(1);
  });

  it("reports every file when the repo has no contract", () => {
    expect(hits(cli(["--repo", fixture(SOURCES)]).json)).toEqual(ALL);
  });

  it("reports every file when the contract is invalid", () => {
    const repo = fixture({
      ...SOURCES,
      ".shipwright/security.yml": SWEEP_CONTRACT.replace("version: 1\n", ""),
    });
    const { code, json } = cli(["--repo", repo]);
    expect(hits(json)).toEqual(ALL);
    expect(json.configErrors.length).toBeGreaterThan(0);
    expect(code).toBe(1);
  });

  it("--base reports a file as new once the change removes its sweep", () => {
    const repo = gitFixture({
      ...SOURCES,
      ".shipwright/security.yml": SWEEP_CONTRACT,
    });
    const args = ["--repo", repo, "--base", "HEAD"];
    expect(hits(cli(args).json)).toEqual([]);
    rmSync(join(repo, "test/auth-sweep.test.ts"));
    expect(hits(cli(args).json)).toEqual(["src/routes/items.ts"]);
  });
});
