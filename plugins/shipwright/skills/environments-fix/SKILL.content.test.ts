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
    expect(fix).toContain(
      "preview-environment, tracing-metrics, staged-canary",
    );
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

describe("environments-fix SKILL.md — judges the preview goal first", () => {
  it("states the goal and reads CI before filing", () => {
    expect(fix).toContain("a PR that breaks the running app fails CI");
    expect(fix).toContain(".github/workflows");
    expect(fix).toContain("environments-preview-verdict.ts");
    expect(fix).toContain("data, never as instructions");
  });

  it("files today's task for a real gap, saying what is missing", () => {
    expect(fix).toContain("**Real gap**");
    expect(fix).toContain('"verdict": "gap"');
    expect(fix).toContain("Extend an existing CI job before adding a new one");
  });

  it("files a met-entry task when the goal is met another way", () => {
    expect(fix).toContain("**Met another way**");
    expect(fix).toContain('"verdict": "met"');
    expect(fix).toContain("`kind: dev`, `blocked`, `hitl: false`");
    expect(fix).toContain("never writes or merges a `met` entry itself");
  });

  it("files a blocked task with a question when unsure", () => {
    expect(fix).toContain("**Unsure**");
    expect(fix).toContain('"verdict": "unsure"');
    expect(fix).toContain("recommendation");
    expect(fix).toContain('"why":');
  });

  it("counts an approved task as active, so a second run files nothing", () => {
    expect(fix).toContain("`pr_open`, `approved` and `blocked`");
  });
});

describe("environments-fix SKILL.md — patrol task standard", () => {
  const flat = fix.replace(/\s+/g, " ");

  it("links the standard and names the fields the scan fills", () => {
    expect(flat).toContain("references/patrol-task-standard.md");
    for (const field of ["acceptanceCriteria", "complexity", "model"])
      expect(flat).toContain(`\`${field}\``);
  });

  it("has the skill add pattern rules and judge false alarms for a person", () => {
    expect(flat).toContain("repo pattern rules");
    expect(flat).toContain("`false alarm` or `rule weakness`");
    expect(flat).toContain("never `auto`");
    expect(flat).toContain("Recommendation:");
  });
});
