import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MERGE_JSON_PATH = join(import.meta.dir, "merge.json");
const MERGE_MD_PATH = join(
  import.meta.dir,
  "..",
  "..",
  "skills",
  "merge",
  "SKILL.md",
);

interface RequiredStep {
  stepNumber: string;
  title: string;
  mandatory: boolean;
  proofOfRunning: string;
  measurable: boolean;
  proofKind: string;
  lane?: string;
}

const steps = (
  JSON.parse(readFileSync(MERGE_JSON_PATH, "utf-8")) as {
    steps: RequiredStep[];
  }
).steps;

describe("merge.json — file structure and schema", () => {
  it("lists the merge steps in order", () => {
    expect(steps.map((s) => s.stepNumber)).toEqual([
      "1a",
      "1b",
      "2a",
      "2b",
      "3a",
      "3b",
      "3c",
      "4",
      "5",
    ]);
  });

  it("each step has the required-steps schema fields", () => {
    for (const step of steps) {
      expect(typeof step.stepNumber).toBe("string");
      expect(step.title.length).toBeGreaterThan(0);
      expect(step.mandatory).toBe(true);
      expect(step.proofOfRunning.length).toBeGreaterThan(0);
      expect(step.measurable).toBe(true);
      expect(step.lane).toBe("any");
    }
  });

  it("every step is self-reported via its own [step-ran:N] line", () => {
    for (const step of steps) {
      expect(step.proofKind).toBe("selfReported");
      expect(step.proofOfRunning).toContain(`step-ran:${step.stepNumber}]`);
    }
  });
});

describe("merge.json — every step is present in the merge SKILL.md", () => {
  const md = readFileSync(MERGE_MD_PATH, "utf-8");

  it("each stepNumber appears as a '## Step N:' / '### Na.' heading", () => {
    const missing = steps
      .map((s) => s.stepNumber)
      .filter((n) => {
        const esc = n.replace(/\./g, "\\.");
        return !(
          new RegExp(`^## Step ${esc}:`, "m").test(md) ||
          new RegExp(`^### ${esc}\\.`, "m").test(md)
        );
      });
    expect(missing).toEqual([]);
  });

  it("the skill tells the run to emit a [step-ran:<id>] line for each step", () => {
    expect(md).toContain("[step-ran:<step-id>]");
    for (const s of steps) expect(md).toContain(s.stepNumber);
  });
});
