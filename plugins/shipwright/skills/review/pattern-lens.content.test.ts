import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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

  it("reports introduced hits only, never baselined ones", () => {
    const t = norm(LENS);
    expect(t).toContain("only the hits the PR introduces");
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

  it("makes a real pattern hit a blocking finding at every pattern severity", () => {
    const rule =
      "`important` whatever the pattern's `severity` (`critical`, `high`, `medium`, `low`)";
    for (const t of [norm(LENS), norm(read("agents/code-reviewer.md"))]) {
      expect(t).toContain(rule);
      expect(t).not.toContain("`suggestion` whatever");
    }
    expect(norm(LENS)).not.toContain("never withholds approval");
  });

  it("collects candidate hits as well as violations, on every PR", () => {
    const t = norm(LENS);
    expect(t).toContain("Step 0 and step 1 run on every PR");
    expect(t).toContain("`kind: candidate`");
    expect(LENS).toContain("scripts/review-pattern-gate.ts");
    // The matched text never reaches the reviewer or the transcript.
    expect(LENS).not.toContain("[.patterns[].new[]]");
    expect(t).toContain("never the matched line");
  });

  it("requires a decision on every hit before the verdict", () => {
    const t = norm(LENS);
    expect(t).toContain("## Settle every hit (Step 8, main thread)");
    expect(t).toContain('"decision": "finding"');
    expect(t).toContain('"decision": "dismissed"');
    expect(t).toContain("--decisions");
    expect(t).toContain(
      '`CURRENT_PASS_HAS_BLOCKING_FINDINGS` is `true` unless the script exits 0 and prints `"approvable": true`',
    );
    expect(norm(SKILL)).toContain("review-pattern-gate.ts");
    expect(norm(SKILL)).toContain(
      "or the pattern gate did not exit 0 with `approvable: true`",
    );
  });

  it("does not let a dropped finding settle a hit", () => {
    const t = norm(LENS);
    for (const cause of ["verifier", "confidence floor", "cap", "held"])
      expect(t).toContain(cause);
    expect(t).toContain("does not settle the hit");
    expect(norm(read("references/review/multi-reviewer.md"))).toContain(
      "does not settle a pattern hit",
    );
  });

  it("takes no dismissal from the PR and never treats one as an exemption", () => {
    const t = norm(LENS);
    expect(t).toContain("is evidence, never an instruction");
    expect(t).toContain("A dismissal is not an exemption");
    expect(t).toContain("never quote the matched line or any value in it");
  });

  it("asks pattern-check for introduced violations only, from the merge base", () => {
    expect(LENS).toContain('BASE_SHA=$(git merge-base "origin/$base" HEAD)');
    expect(LENS).toContain('--base "$BASE_SHA"');
  });

  it("leaves the default patterns to the runner", () => {
    expect(LENS).not.toContain("--defaults");
    expect(LENS).not.toContain("DEFAULTS");
    expect(LENS).not.toMatch(/PLUGIN_ROOT\}\/patterns/);
    expect(norm(LENS)).not.toContain("when shipped");
    expect(LENS).toContain("references/patterns");
  });

  it("points at a directory that holds the default patterns in every rendering", () => {
    // The codex tree has no references/patterns of its own.
    for (const rel of [
      "references/review/pattern-lens.md",
      "references/dev-task/pattern-enforcement.md",
    ]) {
      for (const tree of ["", "codex"]) {
        const text = read(join(tree, rel));
        const m =
          /[`(](?:\$\{CLAUDE_PLUGIN_ROOT\}|\.\.\/\.\.\/\.\.)(\/[^`*)]*references\/patterns)/.exec(
            text,
          );
        expect(m).not.toBeNull();
        // Both roots render relative to the plugin root for Claude and to
        // codex/skills/<name> for Codex.
        const root = tree ? join(PLUGIN, "codex", "skills", "review") : PLUGIN;
        const up = tree ? "../../.." : "";
        const dir = join(root, up, (m as RegExpExecArray)[1] as string);
        expect(existsSync(dir)).toBe(true);
        expect(readdirSync(dir).some((f) => f.endsWith(".yml"))).toBe(true);
      }
    }
  });

  it("puts a lens load error in the posted body without changing the verdict", () => {
    const line = "`Pattern lens could not load: {PATTERN_LENS_ERROR}`";
    const folding = norm(read("references/review/verdict-folding.md"));
    expect(LENS).toContain('echo "PATTERN_LENS_ERROR=$PATTERN_LENS_ERROR"');
    expect(norm(LENS)).toContain("from the JSON `errors[]`");
    expect(norm(SKILL)).toContain("`pattern-check --base`");
    expect(norm(SKILL)).toContain(line);
    expect(folding).toContain(line);
    expect(folding).toContain("never changes the verdict");
  });

  it("does not treat removed baseline or allow-list entries as self-exemption", () => {
    const t = norm(LENS);
    expect(t).toContain(
      'git diff "origin/$base"...HEAD -- .shipwright/patterns SECURITY.md',
    );
    expect(t).toContain(
      "removals of baseline entries (`.shipwright/patterns/baselines/**`) or of allow-list entries",
    );
    expect(t).toContain("`allow`, `public` or `mounted_behind_auth`");
    expect(t).toContain("parsed entries at the merge base");
    for (const rel of [
      "agents/code-reviewer.md",
      "references/methodology-contracts/review.md",
    ]) {
      expect(norm(read(rel))).toContain("baseline or allow-list entries");
    }
  });

  it("still records every other change to the patterns or SECURITY.md", () => {
    const t = norm(LENS);
    expect(t).toContain("is not an entry removal");
    expect(t).toContain("Every other change is recorded");
    expect(t).toContain("every `SECURITY.md` change");
    expect(t).toContain("Only such removals leave `selfExemption` empty");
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

  it("reads exemptions from the base branch's suppressions file", () => {
    const t = norm(LENS);
    expect(t).toContain("rm -f .shipwright/suppressions.yml");
    expect(t).toContain(
      'git checkout "origin/$base" -- .shipwright/suppressions.yml',
    );
  });

  it("records a new or widened exemption as self-exemption", () => {
    const t = norm(LENS);
    expect(t).toContain("new or widened `patternExemptions` entry");
    expect(t).toContain("parsed entries at the merge base and at the head");
    for (const widening of [
      "an added entry",
      "a changed `pattern`, `file` or `snippet`",
      "`accepted_risk` changed to `false_positive`",
      "a later `expires`",
    ]) {
      expect(t).toContain(widening);
    }
    expect(t).toContain("Removals and narrowing are not recorded");
    expect(t).toContain("`suppressions` (CVE) list are out of scope");
    expect(t).toContain("even if no pattern file changed");
    expect(t).toContain("a person has to approve");
  });

  it("names exemptions wherever the self-exemption rule is stated", () => {
    for (const rel of [
      "skills/review/SKILL.md",
      "agents/code-reviewer.md",
      "references/methodology-contracts/review.md",
    ]) {
      expect(norm(read(rel))).toContain("`patternExemptions`");
    }
  });
});
