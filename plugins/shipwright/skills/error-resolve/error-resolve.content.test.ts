import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_PATH = join(
  import.meta.dir,
  "SKILL.md",
);

let skill: string;

beforeAll(() => {
  skill = readFileSync(SKILL_PATH, "utf-8");
});

describe("error-resolve — resolving statuses (MPD-1.6)", () => {
  it("skill lists deployed and done as the only resolving statuses", () => {
    expect(skill).toContain(
      "`deployed` and `done` are the only resolving statuses",
    );
  });

  it("skill states merged, released and pr_open never resolve", () => {
    expect(skill).toMatch(/`merged`, `released` and `pr_open` never resolve/);
    expect(skill).toContain("published library");
  });

  it("skill (formerly also the command) states merged, released and pr_open never resolve", () => {
    expect(skill).toMatch(/`merged`, `released` and `pr_open` never/);
  });
});
