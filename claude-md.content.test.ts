/**
 * Regression guard: CLAUDE.md's "Execution loop" section must describe the
 * lifecycle as plan -> dev-task -> review/patch -> merge, matching
 * docs/architecture.md and docs/agent-ops.md.
 *
 * Content-assertion only: a local file read.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, ".");

function executionLoopSection(): string {
  const content = readFileSync(join(repoRoot, "CLAUDE.md"), "utf8");
  const start = content.indexOf("### Execution loop");
  if (start === -1) {
    throw new Error("CLAUDE.md is missing a '### Execution loop' section");
  }
  const next = content.indexOf("\n### ", start + 1);
  return next === -1 ? content.slice(start) : content.slice(start, next);
}

describe("CLAUDE.md plugin-src workflow", () => {
  it("names plugin-src as where plugin markdown is edited", () => {
    const content = readFileSync(join(repoRoot, "CLAUDE.md"), "utf8");
    expect(content).toContain("plugin-src");
  });
});

describe("CLAUDE.md Execution loop section", () => {
  it("lists plan before dev-task in the phase listing", () => {
    const section = executionLoopSection();
    expect(section).toContain("(plan, dev-task, review, patch, merge)");
  });

  it("includes plan before dev-task in the command arrow chain", () => {
    const section = executionLoopSection();
    const plan = section.indexOf("/shipwright:plan-session");
    const dev = section.indexOf("/shipwright:dev-task");
    expect(plan).toBeGreaterThan(-1);
    expect(dev).toBeGreaterThan(plan);
  });
});
