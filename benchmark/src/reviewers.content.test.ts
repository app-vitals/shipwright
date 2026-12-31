/**
 * The committed reviewers: the built-in reviewer and the baseline, neither
 * publishable. The operator's own reviewers stay out of git.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isExcluded, parseDockerignore } from "../../dockerignore-context.ts";
import { promptFiles } from "./prompt-version.ts";
import {
  LOCAL_REVIEWERS_FILE,
  loadReviewers,
  REVIEWERS_FILE,
} from "./reviewers.ts";

const root = join(import.meta.dir, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const BASELINE = "benchmark/baseline/agents/reviewer.md";

const committed = () => {
  // Without the local file, whatever this machine has in it.
  const result = loadReviewers({ localFile: "" });
  if (!result.ok) throw new Error(JSON.stringify(result.violations));
  return result.reviewers;
};

describe("committed reviewers file", () => {
  test("holds the built-in reviewer and the baseline only", () => {
    expect(
      committed().map((r) => [r.id, r.type, relative(root, r.pluginDir)]),
    ).toEqual([
      ["code-reviewer", "shipwright:code-reviewer", "plugins/shipwright"],
      ["baseline", "benchmark-baseline:reviewer", "benchmark/baseline"],
    ]);
  });

  test("marks nothing publishable", () => {
    expect(committed().filter((r) => r.publishable)).toEqual([]);
    expect(readFileSync(REVIEWERS_FILE, "utf8")).not.toContain("publishable");
  });

  test("has a local file beside it that git ignores", () => {
    const local = relative(root, LOCAL_REVIEWERS_FILE);
    expect(local).toBe("benchmark/reviewers.local.json");
    // No user-level ignore file, so only the repo's .gitignore can match.
    const git = (...args: string[]) =>
      Bun.spawnSync(
        ["git", "-C", root, "-c", "core.excludesFile=/dev/null", ...args],
        { env: { ...process.env } },
      );
    expect(git("check-ignore", "-q", "--no-index", local).exitCode).toBe(0);
    expect(git("ls-files", "--", local).stdout.toString()).toBe("");
  });

  test("keeps the local file out of image build contexts", () => {
    const rules = parseDockerignore(read(".dockerignore"));
    const excluded = (file: string) => isExcluded(rules, relative(root, file));
    expect(excluded(LOCAL_REVIEWERS_FILE)).toBe(true);
    expect(excluded(REVIEWERS_FILE)).toBe(false);
  });
});

describe("built-in reviewer's prompt files", () => {
  test("include the plugin files its definition references", () => {
    const names = promptFiles(
      join(root, "plugins/shipwright"),
      "code-reviewer",
    ).map((file) => file.name);
    const definition = read("plugins/shipwright/agents/code-reviewer.md");
    const direct = definition.match(/references\/[\w/-]+\.(md|yml)/g) ?? [];
    expect(direct.length).toBeGreaterThan(0);
    for (const name of direct) expect(names).toContain(name);
    // Reached only through a referenced file.
    expect(names).toContain("references/dependency-risk-analysis.md");
    expect(names).toContain("references/patterns-schema.md");
    expect(names.filter((n) => n.endsWith("CLAUDE.md"))).toEqual([]);
  });
});

describe("baseline reviewer", () => {
  const text = () => read(BASELINE);

  test("references no other file", () => {
    expect(
      promptFiles(join(root, "benchmark/baseline"), "reviewer").map(
        (file) => file.name,
      ),
    ).toEqual(["agents/reviewer.md"]);
  });

  test("has the launch's tools", () => {
    expect(text()).toContain("\ntools: Read, Glob, Grep\n");
  });

  test("returns the review contract's shape", () => {
    const contract = read(
      "plugins/shipwright/references/methodology-contracts/review.md",
    );
    const category = contract.match(/"category": "([^"]+)"/)?.[1] as string;
    for (const field of [
      "summary",
      "findings",
      "title",
      "file",
      "line",
      "severity",
      "confidence",
      "category",
      "description",
      "suggestion",
      "strengths",
      "recommendation",
      "recommendation_reason",
    ])
      expect(text()).toContain(`"${field}"`);
    expect(text()).toContain(category);
    expect(text()).toContain("critical|important|suggestion");
  });

  test("has none of Shipwright's review rules", () => {
    expect(text()).not.toMatch(
      /shipwright|CLAUDE\.md|principles|patternLens|pre-existing|acceptanceCriteria/i,
    );
  });
});
