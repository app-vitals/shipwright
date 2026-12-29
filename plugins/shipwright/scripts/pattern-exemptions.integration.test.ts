/**
 * plugins/shipwright/scripts/pattern-exemptions.integration.test.ts
 *
 * pattern-check with `patternExemptions` from .shipwright/suppressions.yml:
 * matching, stale and expired entries, baselines, --base and load errors.
 * Real temp repos; time is injected through a Clock.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Clock } from "./clock.ts";
import { check, parseArgs } from "./pattern-check.ts";
import { mapPatternFindings } from "./pattern-findings.ts";

const CLI = join(import.meta.dir, "pattern-check.ts");
const BASELINE = ".shipwright/patterns/baselines/no-eval.json";
const SUPPRESSIONS = ".shipwright/suppressions.yml";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PATTERN = `id: no-eval
kind: enforce
description: no eval
detector:
  type: forbidden-pattern
  pattern: "eval\\\\("
paths: ["src/**/*.ts"]
`;

function write(root: string, rel: string, body: string) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "pattern-exemptions-"));
  dirs.push(d);
  const all = { ".shipwright/patterns/no-eval.yml": PATTERN, ...files };
  for (const [rel, body] of Object.entries(all)) write(d, rel, body);
  return d;
}

interface Entry {
  pattern?: string;
  file?: string;
  snippet?: string;
  expires?: string;
}

function exemptions(...entries: Entry[]): string {
  const rows = entries.map((e) => {
    const row = {
      pattern: e.pattern ?? "no-eval",
      file: e.file ?? "src/a.ts",
      snippet: e.snippet ?? "eval(1);",
      status: e.expires ? "accepted_risk" : "false_positive",
      reason: "Reviewed",
      addedBy: "dave",
      date: "2026-01-01",
      ...(e.expires ? { expires: e.expires } : {}),
    };
    return `  - ${JSON.stringify(row)}`;
  });
  return `patternExemptions:\n${rows.join("\n")}\n`;
}

const clockAt = (iso: string): Clock => ({ now: () => new Date(iso) });

/** Checks a fixture's own patterns; the plugin defaults only when `args` passes `--defaults`. */
function run(repo: string, args: string[] = [], now = "2026-02-01T00:00:00Z") {
  const defaults = args.includes("--defaults") ? [] : ["--no-defaults"];
  const { out, failed } = check(
    parseArgs(["--repo", repo, ...defaults, ...args]),
    clockAt(now),
  );
  return { json: JSON.parse(JSON.stringify(out)), failed };
}

const lines = (list: { file: string; line: number }[]) =>
  list.map((v) => `${v.file}:${v.line}`);

const counts = (over: Record<string, number> = {}) => ({
  new: 0,
  known: 0,
  stale: 0,
  exempted: 0,
  staleExemptions: 0,
  candidates: 0,
  ...over,
});

describe("pattern-check exemptions: matching", () => {
  it("leaves an exempted occurrence out of new and known and counts it", () => {
    const repo = fixture({
      "src/a.ts": "eval(1);\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    const { json, failed } = run(repo);
    expect(failed).toBe(false);
    expect(json.patterns[0].new).toEqual([]);
    expect(json.patterns[0].known).toEqual([]);
    expect(json.patterns[0].exempted).toBe(1);
    expect(json.totals).toEqual(counts({ exempted: 1 }));
    expect(json.staleExemptions).toEqual([]);
  });

  it("covers one occurrence per entry", () => {
    const repo = fixture({
      "src/a.ts": "eval(1);\neval(1);\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    const one = run(repo);
    expect(lines(one.json.patterns[0].new)).toEqual(["src/a.ts:2"]);
    expect(one.failed).toBe(true);
    write(repo, SUPPRESSIONS, exemptions({}, {}));
    const two = run(repo);
    expect(two.failed).toBe(false);
    expect(two.json.totals).toEqual(counts({ exempted: 2 }));
  });

  it.each([
    ["pattern id", { pattern: "other" }],
    ["file", { file: "src/b.ts" }],
    ["line text", { snippet: "eval(2);" }],
  ])("needs the same %s", (_name, entry) => {
    const repo = fixture({
      "src/a.ts": "eval(1);\n",
      [SUPPRESSIONS]: exemptions(entry),
    });
    const { json } = run(repo);
    expect(json.totals).toEqual(counts({ new: 1, staleExemptions: 1 }));
  });

  it("matches a forbidden-path violation on the file path", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": `id: no-eval
kind: enforce
description: x
detector:
  type: forbidden-path
paths: ["src/*.md"]
`,
      "src/n.md": "x\n",
      [SUPPRESSIONS]: exemptions({ file: "src/n.md", snippet: "src/n.md" }),
    });
    expect(run(repo).json.totals).toEqual(counts({ exempted: 1 }));
  });
});

describe("pattern-check exemptions: stale and expired", () => {
  it("fails on an entry that matches nothing, apart from baseline stale", () => {
    const repo = fixture({
      "src/a.ts": "x\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    const { json, failed } = run(repo);
    expect(failed).toBe(true);
    expect(json.totals).toEqual(counts({ staleExemptions: 1 }));
    expect(json.patterns[0].stale).toEqual([]);
    expect(json.staleExemptions).toEqual([
      { pattern: "no-eval", file: "src/a.ts", snippet: "eval(1);" },
    ]);
  });

  it("is not hidden by --update-baseline", () => {
    const repo = fixture({
      "src/a.ts": "x\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    const { json, failed } = run(repo, ["--update-baseline"]);
    expect(failed).toBe(true);
    expect(json.totals.staleExemptions).toBe(1);
  });

  it("stops exempting after the expires day, without calling it stale", () => {
    const repo = fixture({
      "src/a.ts": "eval(1);\n",
      [SUPPRESSIONS]: exemptions({ expires: "2026-03-01" }),
    });
    const last = run(repo, [], "2026-03-01T23:00:00Z");
    expect(last.json.totals).toEqual(counts({ exempted: 1 }));
    const after = run(repo, [], "2026-03-02T00:00:00Z");
    expect(after.json.totals).toEqual(counts({ new: 1 }));
    expect(after.failed).toBe(true);
  });

  it("calls an expired entry that matches nothing stale", () => {
    const repo = fixture({
      "src/a.ts": "x\n",
      [SUPPRESSIONS]: exemptions({ expires: "2026-01-02" }),
    });
    expect(run(repo).json.totals).toEqual(counts({ staleExemptions: 1 }));
  });

  it.each([
    ["unknown", {}, "nope"],
    [
      "disabled",
      {
        ".shipwright/patterns/off.yml":
          "id: shipwright/layering\ndisabled: not needed\n",
      },
      "shipwright/layering",
    ],
    [
      "not applicable",
      {
        ".shipwright/patterns/na.yml": `${PATTERN.replace("no-eval", "na")}applies_when: ["nothing/**"]\n`,
      },
      "na",
    ],
  ])("calls an entry for an %s pattern stale", (_name, files, pattern) => {
    const repo = fixture({
      ...files,
      [SUPPRESSIONS]: exemptions({ pattern }),
    });
    const defaults = join(import.meta.dir, "..", "references", "patterns");
    const { json } = run(repo, ["--defaults", defaults]);
    expect(json.staleExemptions.map((s: Entry) => s.pattern)).toEqual([
      pattern,
    ]);
  });

  it("skips a shipwright/ entry it cannot evaluate with --no-defaults", () => {
    const repo = fixture({
      [SUPPRESSIONS]: exemptions({ pattern: "shipwright/layering" }),
    });
    const { json, failed } = run(repo);
    expect(failed).toBe(false);
    expect(json.totals).toEqual(counts());
  });
});

describe("pattern-check exemptions: candidates", () => {
  const candidate = {
    ".shipwright/patterns/no-eval.yml": PATTERN.replace(
      "kind: enforce",
      "kind: candidate",
    ),
  };

  it("takes an exempted occurrence out of a candidate's hits", () => {
    const repo = fixture({
      ...candidate,
      "src/a.ts": "eval(1);\neval(2);\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    const { json, failed } = run(repo);
    expect(failed).toBe(false);
    expect(lines(json.candidates[0].hits)).toEqual(["src/a.ts:2"]);
    expect(json.candidates[0].exempted).toBe(1);
    expect(json.totals).toEqual(counts({ exempted: 1, candidates: 1 }));
  });

  it("fails on a stale exemption for a candidate", () => {
    const repo = fixture({
      ...candidate,
      "src/a.ts": "x\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    const { json, failed } = run(repo);
    expect(failed).toBe(true);
    expect(json.staleExemptions).toEqual([
      { pattern: "no-eval", file: "src/a.ts", snippet: "eval(1);" },
    ]);
  });
});

describe("pattern-check exemptions: baselines", () => {
  const baseline = JSON.stringify({
    version: 1,
    entries: [{ file: "src/a.ts", snippet: "eval(1);" }],
  });
  const entries = (repo: string) =>
    JSON.parse(readFileSync(join(repo, BASELINE), "utf8")).entries;

  it("makes a baseline entry for an exempted occurrence stale, and removes it", () => {
    const repo = fixture({
      "src/a.ts": "eval(1);\n",
      [BASELINE]: baseline,
      [SUPPRESSIONS]: exemptions({}),
    });
    expect(run(repo).json.totals).toEqual(counts({ stale: 1, exempted: 1 }));
    expect(run(repo, ["--update-baseline"]).failed).toBe(false);
    expect(entries(repo)).toEqual([]);
  });

  it("leaves exempted occurrences out of --init-baseline", () => {
    const repo = fixture({
      "src/a.ts": "eval(1);\n",
      "src/b.ts": "eval(2);\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    run(repo, ["--init-baseline"]);
    expect(entries(repo)).toEqual([{ file: "src/b.ts", snippet: "eval(2);" }]);
  });
});

describe("pattern-check exemptions: --base", () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      // Keep the two that hide the global and system git config.
      ([k]) => !/^GIT_(?!CONFIG_(GLOBAL|NOSYSTEM)$)/.test(k),
    ),
  );
  const git = (repo: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
      { env, encoding: "utf8" },
    );
  const commit = (repo: string) => {
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
  };

  it("does not let an exempted base copy absorb an added duplicate", () => {
    const repo = fixture({
      "src/a.ts": "eval(1);\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    commit(repo);
    write(repo, "src/a.ts", "eval(1);\neval(1);\n");
    const { json, failed } = run(repo, ["--base", "HEAD"]);
    expect(lines(json.patterns[0].new)).toEqual(["src/a.ts:2"]);
    expect(failed).toBe(true);
  });

  it("still ignores a duplicate that was already at the base", () => {
    const repo = fixture({
      "src/a.ts": "eval(1);\neval(1);\n",
      [SUPPRESSIONS]: exemptions({}),
    });
    commit(repo);
    expect(run(repo, ["--base", "HEAD"]).json.totals).toEqual(
      counts({ exempted: 1 }),
    );
  });
});

describe("pattern-check exemptions: load errors", () => {
  const cli = (repo: string) => {
    const r = Bun.spawnSync(["bun", CLI, "--repo", repo], {
      env: { ...process.env },
      stdout: "pipe",
    });
    return { code: r.exitCode, json: JSON.parse(r.stdout.toString()) };
  };

  it("exits 2 listing every problem with the file name", () => {
    const repo = fixture({
      [SUPPRESSIONS]:
        "patternExemptions:\n  - { pattern: no-eval, file: src/a.ts }\n",
    });
    const { code, json } = cli(repo);
    expect(code).toBe(2);
    expect(json.error).toBe("invalid suppressions");
    expect(json.errors.length).toBeGreaterThan(1);
    for (const e of json.errors)
      expect(e).toStartWith(`${SUPPRESSIONS}: patternExemptions[0]: `);
  });

  it("exits 2 on a YAML syntax error", () => {
    const { code, json } = cli(fixture({ [SUPPRESSIONS]: "a: [\n" }));
    expect(code).toBe(2);
    expect(json.errors[0]).toContain("YAML parse error");
  });

  it("does not validate the CVE suppressions list", () => {
    const repo = fixture({ [SUPPRESSIONS]: "suppressions:\n  - rule: nope\n" });
    const { code, json } = cli(repo);
    // Not a load error here; the config schema check is what fails it.
    expect(code).toBe(1);
    expect(json.error).toBeUndefined();
    expect(json.configErrors.map((e: { field: string }) => e.field)).toContain(
      "suppressions[0].rule",
    );
  });
});

describe("pattern-findings with exemptions", () => {
  it("reports the exempted count and stale exemptions without line text", () => {
    const repo = fixture({
      "src/a.ts": "eval(1);\n",
      [SUPPRESSIONS]: exemptions({}, { file: "src/gone.ts" }),
    });
    const out = mapPatternFindings(run(repo, ["--metrics"]).json);
    expect(out.exempted).toBe(1);
    expect(out.staleExemptions).toEqual([
      { pattern: "no-eval", file: "src/gone.ts" },
    ]);
    expect(out.findings).toEqual([]);
  });
});
