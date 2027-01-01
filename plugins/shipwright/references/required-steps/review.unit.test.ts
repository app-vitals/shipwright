import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REVIEW_JSON_PATH = join(import.meta.dir, "review.json");
const REVIEW_MD_PATH = join(
  import.meta.dir,
  "..",
  "..",
  "skills",
  "review",
  "SKILL.md",
);

interface RequiredStep {
  stepNumber: string;
  title: string;
  mandatory: boolean;
  proofOfRunning: string;
  measurable: boolean;
  lane?: "any" | "review" | "conflict" | "ci";
}

const steps = (
  JSON.parse(readFileSync(REVIEW_JSON_PATH, "utf-8")) as {
    steps: RequiredStep[];
  }
).steps;
const byNumber = (n: string) => steps.find((s) => s.stepNumber === n);

describe("review.json — file structure and schema", () => {
  it("has a non-empty steps array", () => {
    expect(Array.isArray(steps)).toBe(true);
    expect(steps.length).toBeGreaterThan(0);
  });

  it("each step has stepNumber, title, mandatory, proofOfRunning, measurable, lane", () => {
    for (const step of steps) {
      expect(typeof step.stepNumber).toBe("string");
      expect(step.title.length).toBeGreaterThan(0);
      expect(typeof step.mandatory).toBe("boolean");
      expect(step.proofOfRunning.length).toBeGreaterThan(0);
      expect(typeof step.measurable).toBe("boolean");
      expect(["any", "review", "conflict", "ci"]).toContain(step.lane);
    }
  });
});

describe("review.json — measurable steps", () => {
  it("Step 7 is a measurable agent dispatch", () => {
    const step = byNumber("7");
    expect(step?.measurable).toBe(true);
    expect(step?.proofOfRunning.toLowerCase()).toContain("agent dispatch");
  });

  it("Step 11b is measurable from a complete event in the run window", () => {
    const step = byNumber("11b");
    expect(step?.measurable).toBe(true);
    expect(step?.mandatory).toBe(true);
    for (const text of ["complete", "run window", "never skipped"]) {
      expect(step?.proofOfRunning).toContain(text);
    }
  });
});

describe("review.json — step 10.4 proof text", () => {
  it("names the ran rule, not_recorded and the reason", () => {
    const step = byNumber("10.4") as RequiredStep;
    for (const text of [
      "not_recorded",
      "no scan status stored",
      "never skipped",
    ]) {
      expect(step.proofOfRunning).toContain(text);
    }
  });
});

describe("review.json — self-reported steps (one-shot-evidence 5.2)", () => {
  it("steps 5, 6.1, 10.5, 10.6 are measurable and self-reported", () => {
    for (const n of ["5", "6.1", "10.5", "10.6"]) {
      const step = byNumber(n) as RequiredStep & { proofKind: string };
      expect(step).toBeDefined();
      expect(step.measurable).toBe(true);
      expect(step.proofKind).toBe("selfReported");
      expect(step.proofOfRunning).toContain(`step-ran:${n}`);
    }
  });

  it("11a is self-reported with the pass script's proof line, and 10.4 stays a stored-proof step", () => {
    const step = byNumber("11a") as RequiredStep & { proofKind: string };
    expect(step.measurable).toBe(true);
    expect(step.proofKind).toBe("selfReported");
    expect(step.proofOfRunning).toContain("step-ran:11a");
    expect(step.proofOfRunning).toContain("Review pass recorded");
    expect(steps.map((s) => s.stepNumber)).toEqual([
      "5",
      "6.1",
      "7",
      "9.5",
      "10.4",
      "10.5",
      "10.6",
      "11a",
      "11b",
    ]);
  });

  it("no step is left unmeasured", () => {
    for (const s of steps) {
      expect((s as RequiredStep & { proofKind: string }).proofKind).not.toBe(
        "unmeasured",
      );
    }
  });
});

describe("review.json — stored-proof steps (one-shot-evidence 5.1)", () => {
  it("9.5 is measurable and self-reported", () => {
    const step = byNumber("9.5") as RequiredStep & { proofKind: string };
    expect(step.measurable).toBe(true);
    expect(step.proofKind).toBe("selfReported");
    expect(step.proofOfRunning).toContain("step-ran:9.5");
  });

  it("10.4 is measurable from the stored privateScanStatus", () => {
    const step = byNumber("10.4") as RequiredStep & { proofKind: string };
    expect(step.measurable).toBe(true);
    expect(step.proofKind).toBe("taskStoreState");
    expect(step.proofOfRunning).toContain("privateScanStatus");
  });
});

describe("review.json — every step is present in review.md", () => {
  it("each stepNumber appears as a '## Step N:' / '### Step N:' heading", () => {
    const md = readFileSync(REVIEW_MD_PATH, "utf-8");
    const missing = steps
      .map((s) => s.stepNumber)
      .filter(
        (n) =>
          !new RegExp(`^#{2,3} Step ${n.replace(/\./g, "\\.")}:`, "m").test(md),
      );
    expect(missing).toEqual([]);
  });
});
