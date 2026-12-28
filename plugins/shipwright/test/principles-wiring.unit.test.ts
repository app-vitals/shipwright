/**
 * principles.md wiring tests — PRN-2.3
 *
 * Verifies plan-session.md and dev-task.md each reference the shared
 * references/principles.yml file — net-new wiring so generated tasks (plan-session)
 * and execution guidance (dev-task) reflect the architecture/testing principles
 * defined there.
 *
 * Content-assertion only: existsSync/readFileSync, no I/O beyond local file
 * reads (mirrors principles-content.content.test.ts).
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// plugins/shipwright/test/ → plugins/shipwright/
const pluginRoot = resolve(import.meta.dir, "..");

function pluginPath(...parts: string[]): string {
  return join(pluginRoot, ...parts);
}

const planSessionPath = pluginPath("skills", "plan-session", "SKILL.md");
const devTaskPath = pluginPath("skills", "dev-task", "SKILL.md");

function readPlanSession(): string {
  return readFileSync(planSessionPath, "utf8");
}

function readDevTask(): string {
  return readFileSync(devTaskPath, "utf8");
}

describe("principles.md wiring — files exist", () => {
  it("skills/plan-session/SKILL.md exists", () => {
    expect(existsSync(planSessionPath)).toBe(true);
  });

  it("skills/dev-task/SKILL.md exists", () => {
    expect(existsSync(devTaskPath)).toBe(true);
  });
});

describe("plan-session.md — references principles.md", () => {
  it("mentions references/principles.yml", () => {
    expect(readPlanSession()).toContain("references/principles.yml");
  });

  it("references principles.md near task generation guidance (Step 5: Task Breakdown)", () => {
    const content = readPlanSession();
    const stepIndex = content.indexOf("## Step 5: Task Breakdown");
    const nextStepIndex = content.indexOf("## Step 5.5: HITL Detection");
    expect(stepIndex).toBeGreaterThan(-1);
    expect(nextStepIndex).toBeGreaterThan(stepIndex);
    const stepSection = content.slice(stepIndex, nextStepIndex);
    expect(stepSection).toContain("references/principles.yml");
  });
});

describe("dev-task.md — references principles.md", () => {
  it("mentions references/principles.yml", () => {
    expect(readDevTask()).toContain("references/principles.yml");
  });

  it("references principles.md in the Step 6 simplify guidance", () => {
    const content = readDevTask();
    const stepIndex = content.indexOf("## Step 6: Simplify");
    const nextIndex = content.indexOf("## Step 6.5");
    expect(stepIndex).toBeGreaterThan(-1);
    expect(nextIndex).toBeGreaterThan(stepIndex);
    expect(content.slice(stepIndex, nextIndex)).toContain(
      "references/principles.yml",
    );
  });
});
