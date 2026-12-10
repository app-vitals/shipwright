import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const content = readFileSync(
  join(import.meta.dir, "spec-compliance-reviewer.md"),
  "utf-8",
);
const frontmatter = content.split("---")[1] ?? "";

describe("spec-compliance-reviewer.md — agent definition", () => {
  it("is named spec-compliance-reviewer", () => {
    expect(frontmatter).toMatch(/^name: spec-compliance-reviewer$/m);
  });

  it("has a read-only tool list", () => {
    const tools = frontmatter.match(/^tools: (.+)$/m)?.[1] ?? "";
    expect(tools.split(",").map((t) => t.trim())).toEqual([
      "Glob",
      "Grep",
      "LS",
      "Read",
    ]);
  });

  it("reports MET / PARTIAL / NOT MET per criterion", () => {
    for (const verdict of ["MET", "PARTIAL", "NOT MET"]) {
      expect(content).toContain(verdict);
    }
  });
});
