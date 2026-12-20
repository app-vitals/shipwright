import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { statedIdMatchesStep } from "../../../admin/src/coding/dev-task-adherence-reasons.ts";

const read = (p: string) => readFileSync(join(import.meta.dir, p), "utf-8");
const REF = "../references/stated-reasons.md";

describe("stated-reason instruction", () => {
  for (const cmd of ["dev-task", "review", "patch"]) {
    it(`${cmd}.md carries the instruction and links the reference`, () => {
      const md = read(`../skills/${cmd}/SKILL.md`);
      expect(md).toContain("[missed-step:<step-id>] <reason>");
      expect(md).toContain(REF);
      expect(md.toLowerCase()).toContain("a missing reason never blocks the run");
    });
  }

  it("reference defines the tag format and states it never blocks", () => {
    const ref = read(REF);
    expect(ref).toContain("[missed-step:<step-id>] <short reason>");
    expect(ref).toContain("a missing reason never blocks the run");
  });

  for (const cmd of ["dev-task", "review", "patch"]) {
    it(`lists every ${cmd} step id, and each resolves to a step`, () => {
      const steps: { stepNumber: string }[] = JSON.parse(
        read(`../references/required-steps/${cmd}.json`),
      ).steps;
      const line = read(REF)
        .split("\n")
        .find((l) => l.startsWith(`- ${cmd}: `));
      expect(line).toBeDefined();
      const listed = [...(line ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      expect(listed.sort()).toEqual(steps.map((s) => s.stepNumber).sort());
      for (const id of listed) {
        const hits = steps.filter((s) => statedIdMatchesStep(id, s.stepNumber));
        expect(hits.map((s) => s.stepNumber)).toEqual([id]);
      }
    });
  }

  it("dev-task.md lists the dev-task ids next to the instruction", () => {
    const md = read("../skills/dev-task/SKILL.md");
    for (const id of ["5", "6", "6.5", "7", "8", "8.5", "9", "9b", "10"]) {
      expect(md).toContain(`\`${id}\``);
    }
  });
  it("reference has a correct example line", () => {
    expect(read(REF)).toContain("[missed-step:6.5] ");
  });
});
