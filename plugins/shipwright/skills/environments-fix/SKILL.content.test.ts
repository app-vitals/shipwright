import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const fix = readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");

describe("environments-fix SKILL.md", () => {
  it("requires --repo and prints usage", () => {
    expect(fix).toContain("name: environments-fix");
    expect(fix).toContain(
      "Usage: /shipwright:environments-fix --repo org/repo [--dry-run]",
    );
  });

  it("routes auto / review / plan per check", () => {
    expect(fix).toContain("lockfile, tool-versions");
    expect(fix).toContain("structured-logging, error-tracking");
    expect(fix).toContain("preview-environment, tracing-metrics, staged-canary");
    expect(fix).toContain("`needs-review:`");
    expect(fix).toContain("`kind: prd`, `hitl: true`");
  });

  it("explains each task with why, to pass, fit to repo and waiver, naming no specific repo", () => {
    for (const label of ["Why", "To pass", "Fit to this repo", "Waiver"])
      expect(fix).toContain(label);
    expect(fix).not.toContain("docs/preview-environment.md");
    expect(fix).not.toContain("scripts/preview-env.ts");
  });

  it("dedups pagination-safely and never opens PRs", () => {
    expect(fix).toContain("limit=1000");
    expect(fix).toContain("nextCursor");
    expect(fix).toContain("never opens PRs");
  });
});

describe("environments-fix — queued tasks carry priority low", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  it("sets priority low in the task template", () => {
    expect(skill).toContain('"priority": "low"');
  });
});
