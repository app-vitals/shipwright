import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (p: string) => readFileSync(join(import.meta.dir, p), "utf-8");
const REF = "../references/stated-reasons.md";

describe("stated-reason instruction", () => {
  for (const cmd of ["dev-task", "review", "patch"]) {
    it(`${cmd}.md carries the instruction and links the reference`, () => {
      const md = read(`${cmd}.md`);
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
});
