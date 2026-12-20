import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

describe("commands directory layout", () => {
  it("has no references/ subdirectory (Claude Code would register its files as commands)", () => {
    expect(existsSync(join(import.meta.dir, "references"))).toBe(false);
  });

  it("keeps escalation-pattern.md under plugins/shipwright/references", () => {
    expect(
      existsSync(join(import.meta.dir, "..", "references", "escalation-pattern.md")),
    ).toBe(true);
  });
});
