/**
 * test-readiness recorded-fixture drift check — opt-in rule
 *
 * Verifies that the test-readiness skills treat an automated refresh of
 * recorded fixtures as opt-in: repo-config holds the canonical definition, and
 * each phase skill carries a local rule naming the opt-in declaration.
 *
 * Content-assertion only: readFileSync, no I/O beyond local file reads.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// plugins/shipwright/test/ → plugins/shipwright/
const pluginRoot = resolve(import.meta.dir, "..");

const OPT_IN_SECTION = "`## Recorded-fixture drift check`";

function readSkill(skill: string): string {
  return readFileSync(join(pluginRoot, "skills", skill, "SKILL.md"), "utf8");
}

/**
 * Text from the line starting with `start` up to the line starting with `end`,
 * with runs of whitespace collapsed so wrapping does not affect matching.
 */
function section(skill: string, start: string, end: string): string {
  const content = readSkill(skill);
  const from = content.indexOf(`\n${start}`);
  if (from === -1) throw new Error(`${skill}: missing heading '${start}'`);
  const to = content.indexOf(`\n${end}`, from + 1);
  if (to === -1) throw new Error(`${skill}: missing heading '${end}'`);
  return content.slice(from, to).replace(/\s+/g, " ");
}

function canonical(): string {
  return section(
    "repo-config",
    "## Recorded-fixture drift check (opt-in)",
    "## The pairing rule",
  );
}

describe("repo-config — canonical recorded-fixture drift check definition", () => {
  it("is off by default and says how to opt in", () => {
    const text = canonical();
    expect(text).toContain("Off by default");
    expect(text).toContain(OPT_IN_SECTION);
    expect(text).toContain("`enabled`");
    expect(text).toContain("`CLAUDE.md`");
    expect(text).toContain(
      "No section, or any other value, means not opted in",
    );
  });

  it("treats a missing check as no gap and files no task", () => {
    const text = canonical();
    expect(text).toContain("a missing check is not a gap");
    expect(text).toContain("files a task");
    expect(text).toContain("inventory finding");
    expect(text).toContain("re-recording");
  });

  it("keeps hand-written fixtures as ordinary test work", () => {
    expect(canonical()).toContain("remain ordinary test work");
  });

  it("is neither a smoke test nor a canary test", () => {
    expect(canonical()).toContain("neither a smoke test nor a canary test");
  });

  it("does not gate pull requests", () => {
    const text = canonical();
    expect(text).toContain("never runs on pull requests");
    expect(text).toContain("not part of the `CI` check");
    expect(text).toContain("gates neither merge nor deploy");
  });
});

const PHASE_RULES = [
  {
    skill: "test-inventory",
    start: "### Step 1 ",
    end: "### Step 2 ",
    rule: "no inventory row, finding or ambiguous item",
  },
  {
    skill: "test-design",
    start: "### Step 3 ",
    end: "### Step 4 ",
    rule: "includes a drift check only when",
  },
  {
    skill: "test-migration",
    start: "### Step 6 ",
    end: "### Step 7 ",
    rule: "no `net-new` or `promote` entry",
  },
  {
    skill: "test-roadmap",
    start: "### 6. Open risks",
    end: "## Process",
    rule: "no task and no open-risk entry",
  },
  {
    skill: "test-fix",
    start: "## Step 2:",
    end: "## Step 3:",
    rule: "do not file it",
  },
] as const;

describe("phase skills — recorded-fixture drift check is opt-in", () => {
  for (const { skill, start, end, rule } of PHASE_RULES) {
    it(`${skill} carries the rule and names the opt-in declaration`, () => {
      const text = section(skill, start, end);
      expect(text).toContain(rule);
      expect(text).toContain(OPT_IN_SECTION);
      expect(text).toContain("`enabled`");
      expect(text).toContain("repo-config/SKILL.md");
    });
  }

  it("test-roadmap allows at most one task when opted in, never a CI gate", () => {
    const text = section("test-roadmap", "### 6. Open risks", "## Process");
    expect(text).toContain("at most one task");
    expect(text).toContain("never a `CI` job or required check");
  });

  it("test-fix Step 2 prints a skip line naming the opt-in section", () => {
    const text = section("test-fix", "## Step 2:", "## Step 3:");
    expect(text).toContain("Skipping {T-NNN} — recorded-fixture drift check");
    expect(text).toContain("--dry-run");
  });
});
