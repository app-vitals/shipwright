import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkConfig } from "./config-schemas.ts";
import { PLUGIN_DEFAULTS_DIR } from "./patterns.ts";

const CLI = join(import.meta.dir, "pattern-check.ts");
const dirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "config-schemas-"));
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

function cli(args: string[]) {
  const r = Bun.spawnSync(["bun", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = r.stdout.toString();
  return { code: r.exitCode, text, json: text ? JSON.parse(text) : null };
}

const BAD_COVERAGE = `{"maxExcludedPct": "s3cret-value", "excludePrefixes": [], "excludeSubstrings": []}`;

describe("checkConfig", () => {
  it("passes a repo with no config", () => {
    expect(checkConfig(fixture({ "src/a.ts": "x\n" }))).toEqual([]);
    expect(checkConfig(fixture({ ".shipwright/notes.txt": "x\n" }))).toEqual(
      [],
    );
  });

  it("ignores files it does not know", () => {
    const repo = fixture({
      ".shipwright/unknown.json": "not json",
      ".shipwright/coverage-floor.json": "{",
      ".shipwright/coverage.yml": ": :",
      ".shipwright/patterns/readme.yaml": "[",
      ".shipwright/patterns/nested/x.yml": "[",
      ".shipwright/patterns/baselines/x.txt": "[",
      ".shipwright/workspace/repos/r/.shipwright/coverage.json": "{",
    });
    expect(checkConfig(repo)).toEqual([]);
  });

  it("names the file and field of every invalid file", () => {
    const repo = fixture({
      ".shipwright/coverage.json": BAD_COVERAGE,
      ".shipwright/security-principles.yml": "principles: 3\n",
      ".shipwright/patterns/x.yml": "id: x\n",
      ".shipwright/patterns/baselines/shipwright/y.json": "{}",
    });
    const got = checkConfig(repo).map((e) => `${e.file}: ${e.field}`);
    expect(got).toContain(".shipwright/coverage.json: maxExcludedPct");
    expect(got).toContain(".shipwright/security-principles.yml: principles");
    expect(got).toContain(".shipwright/patterns/x.yml: kind");
    expect(got).toContain(
      ".shipwright/patterns/baselines/shipwright/y.json: entries",
    );
  });
});

describe("pattern-check config schemas", () => {
  it("fails on an invalid config file and does not print its values", () => {
    const repo = fixture({ ".shipwright/coverage.json": BAD_COVERAGE });
    for (const defaults of [
      ["--defaults", PLUGIN_DEFAULTS_DIR],
      ["--no-defaults"],
    ]) {
      const { code, text, json } = cli(["--repo", repo, ...defaults]);
      expect(code).toBe(1);
      expect(json.configErrors).toEqual([
        {
          file: ".shipwright/coverage.json",
          field: "maxExcludedPct",
          message: "must be of type number",
        },
      ]);
      expect(text).not.toContain("s3cret-value");
    }
  });

  it("passes a repo with no config", () => {
    const { code, json } = cli(["--repo", fixture({ "src/a.ts": "x\n" })]);
    expect(code).toBe(0);
    expect(json.configErrors).toEqual([]);
  });

  it("passes this repository's own config", () => {
    expect(checkConfig(join(import.meta.dir, "..", "..", ".."))).toEqual([]);
  });
});

describe("shipwright/config-format on docs/patrols", () => {
  const flagged = (files: Record<string, string>) => {
    const { code, json } = cli(["--repo", fixture(files)]);
    const p = json.patterns.find(
      (x: { id: string }) => x.id === "shipwright/config-format",
    );
    return { code, files: p?.new.map((v: { file: string }) => v.file) };
  };

  it("flags the waiver file on a repo with no .shipwright directory", () => {
    expect(
      flagged({ "docs/patrols/environments-waivers.json": `{"waivers":[]}` }),
    ).toEqual({ code: 1, files: ["docs/patrols/environments-waivers.json"] });
  });

  it("leaves other data files under docs/ alone", () => {
    const got = flagged({
      ".shipwright/coverage.json": `{"maxExcludedPct":5,"excludePrefixes":[],"excludeSubstrings":[]}`,
      "docs/patrols/environments.md": "# report\n",
      "docs/patrols/metrics.json": "{}",
      "docs/patrols/history.yml": "a: 1\n",
      "docs/api/openapi.json": "{}",
      "docs/environments-waivers.json": "{}",
    });
    expect(got).toEqual({ code: 0, files: [] });
  });
});
