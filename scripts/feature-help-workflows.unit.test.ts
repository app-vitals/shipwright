/**
 * scripts/feature-help-workflows.unit.test.ts
 *
 * Static checks for the workflow scripts in .claude/workflows/ that run the
 * feature-help procedure over a list of features. The scripts are run by the
 * Claude Code Workflow tool, which wraps the body in an async function, so a
 * top-level `return` and `await` are legal there and nowhere else. These
 * checks keep them parseable and free of machine-specific paths.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", ".claude", "workflows");
const SCRIPTS = readdirSync(DIR)
  .filter((f) => f.endsWith(".js"))
  .sort();

/** Globals the Workflow tool provides to a script body. */
const HOOKS = [
  "args",
  "agent",
  "pipeline",
  "parallel",
  "phase",
  "log",
  "budget",
  "workflow",
];

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...params: string[]
) => unknown;

describe("feature-help workflow scripts", () => {
  test("both runners are present", () => {
    expect(SCRIPTS).toContain("feature-help.js");
    expect(SCRIPTS).toContain("feature-help-resolve.js");
  });

  for (const name of SCRIPTS) {
    const source = readFileSync(join(DIR, name), "utf8");

    test(`${name} starts with a literal meta block naming itself`, () => {
      expect(source.startsWith("export const meta = {")).toBe(true);
      expect(source).toContain(`name: '${name.replace(/\.js$/, "")}'`);
    });

    test(`${name} parses as a workflow body`, () => {
      const body = source.replace(/^export const meta/, "const meta");
      expect(() => new AsyncFunction(...HOOKS, body)).not.toThrow();
    });

    test(`${name} holds no machine-specific path`, () => {
      expect(source).not.toMatch(/\/(Users|home)\/[A-Za-z0-9._-]+\//);
      expect(source).not.toContain("/private/tmp");
    });

    test(`${name} takes the worktree folder as an argument`, () => {
      expect(source).toContain("args.worktreeRoot");
    });

    test(`${name} never calls a clock or random source`, () => {
      // The Workflow tool rejects these: they would break resume.
      expect(source).not.toMatch(/Date\.now\(|Math\.random\(|new Date\(\)/);
    });
  }
});
