import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
const LENS = readFileSync(
  join(import.meta.dir, "..", "..", "references", "review", "pattern-lens.md"),
  "utf8",
);
const PLUGIN = join(import.meta.dir, "..", "..");
const read = (rel: string) => readFileSync(join(PLUGIN, rel), "utf8");
const norm = (s: string) => s.replace(/\s+/g, " ");

describe("review pattern lens", () => {
  it("SKILL.md runs the lens at Step 5.9 and passes patternLens to the reviewer", () => {
    expect(SKILL).toContain("Step 5.9, pattern lens:");
    expect(SKILL).toContain("references/review/pattern-lens.md");
    expect(norm(SKILL)).toContain("Also pass `patternLens`");
  });

  it("runs pattern-check against the PR head and reads patterns, candidates and SECURITY.md", () => {
    expect(LENS).toContain("scripts/pattern-check.ts");
    expect(LENS).toContain("duplication-patrol");
    expect(LENS).toContain("## Security model");
    expect(LENS).toContain("SECURITY.md");
  });

  it("reports new violations only, never baselined ones", () => {
    const t = norm(LENS);
    expect(t).toContain("Use only each pattern's `new` entries");
    expect(t).toContain("`known` entries are baselined and are never reported");
  });

  it("flags a second implementation of a canonical home, citing file and pattern id", () => {
    const t = norm(LENS);
    expect(t).toContain("second implementation");
    expect(t).toContain("canonical_home");
    expect(t).toContain("pattern id");
  });

  it("stays silent when no covered code is touched", () => {
    const t = norm(LENS);
    expect(t).toContain("skipped (no covered code)");
    expect(t).toContain("still approves");
  });

  it("is non-fatal", () => {
    expect(norm(LENS)).toContain("never a skipped, delayed or failed review");
  });

  it("reads patterns, baselines and SECURITY.md from the base branch and flags PR edits to them", () => {
    const t = norm(LENS);
    expect(t).toContain('git checkout "origin/$base" -- .shipwright/patterns');
    expect(t).toContain('git show "origin/$base:SECURITY.md"');
    expect(t).toContain("never from the PR head");
    expect(t).toContain("is itself a finding");
    expect(t).toContain("git ls-tree origin/$base .shipwright/patterns");
    expect(t).toContain("even when the lens is otherwise skipped");
  });

  it("filters open duplication candidates by status", () => {
    const t = norm(LENS);
    expect(t).toContain("&status=open&limit=200");
    expect(t).toContain("&status=ready_to_propose");
  });

  it("maps pattern severity to the reviewer scale so enforce violations can block", () => {
    const t = norm(LENS);
    expect(t).toContain(
      "`critical` → `critical`, `high` → `important`, `medium` / `low` → `suggestion`",
    );
    expect(t).not.toContain("severity from the pattern's `severity`");
  });

  it("routes self-exemption hits to the reviewer even when the lens is skipped", () => {
    const t = norm(LENS);
    expect(t).toContain("with only `selfExemption` set");
    expect(t).toContain(
      "a skipped lens still passes `selfExemption` to Step 7",
    );
    expect(t).toContain(
      "**Self-exemption.** Each `selfExemption` entry is a finding (`important`",
    );
    expect(norm(SKILL)).toContain("always passes its `selfExemption` hits");
  });

  it("declares patternLens in the reviewer contract, code-reviewer agent and step7 dispatch", () => {
    for (const rel of [
      "references/methodology-contracts/review.md",
      "agents/code-reviewer.md",
      "references/review/step7-dispatch.md",
    ]) {
      const t = norm(read(rel));
      expect(t).toContain("`patternLens`");
      expect(t).toContain("pattern-lens.md");
    }
  });
});
