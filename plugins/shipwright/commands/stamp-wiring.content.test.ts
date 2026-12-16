import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (f: string) => readFileSync(join(import.meta.dir, f), "utf-8");

describe("document registration sends the run stamp (quality-recording 4.2)", () => {
  it("prd registers its spec with the stamp", () => {
    const md = read("prd.md");
    const line = md.split("\n").find((l) => l.startsWith("4a. "));
    expect(line).toContain("scripts/stamp.ts");
    expect(line).toContain("pluginVersion");
  });
  it("plan-session stamps the plan POST", () => {
    const md = read("plan-session.md");
    expect(md).toContain('--argjson stamp "$STAMP_JSON"');
    expect(md).toContain("repos: $repos} + $stamp");
  });
  it("plan-session stamps the autonomous spec registration", () => {
    const md = read("plan-session.md");
    expect(md).toContain("scripts/stamp.ts\" --autonomous` (merge its");
  });
});
