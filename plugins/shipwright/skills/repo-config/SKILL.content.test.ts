/**
 * repo-config content tests — rising coverage minimum checked inside `CI`.
 *
 * The coverage check is not a branch-protection settings task: it runs in the
 * single test job (or a `coverage-check` job that `CI` needs) on complete
 * all-layer results, starts at current coverage and rises to 90%.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");

let content: string;

beforeAll(() => {
  content = existsSync(SKILL_MD_PATH)
    ? readFileSync(SKILL_MD_PATH, "utf-8")
    : "";
});

describe("SKILL.md — file exists and has content", () => {
  it("file exists", () => {
    expect(existsSync(SKILL_MD_PATH)).toBe(true);
  });

  it("is non-empty", () => {
    expect(content.length).toBeGreaterThan(200);
  });
});

describe("SKILL.md — frontmatter", () => {
  it("has frontmatter with name: repo-config", () => {
    expect(content).toContain("name: repo-config");
  });

  it("has frontmatter with a description field", () => {
    expect(content).toMatch(/^description:/m);
  });
});

describe("SKILL.md — existing 2-stage pairing table stays intact", () => {
  it("still has the original pairing-rule section header", () => {
    expect(content).toContain("## The pairing rule (Phase 4 — test-roadmap)");
  });

  it("still documents the original workflow -> branch-protection table", () => {
    expect(content).toContain(
      "| Workflow task | Paired branch-protection task |",
    );
    expect(content).toContain(
      "Create / update `test.yml` that first sets up, or switches to, the required `CI` check",
    );
    expect(content).toContain("Add canary workflow");
    expect(content).toContain("Add deploy workflow");
  });

  it("still documents the depends_on sequencing rationale", () => {
    expect(content).toContain("`depends_on`");
    expect(content).toMatch(/chicken-and-egg/i);
  });
});

const COVERAGE_HEADING = "## Coverage minimum (rising, checked inside `CI`)";

describe("SKILL.md — rising coverage minimum section", () => {
  const getSection = () => {
    const idx = content.indexOf(COVERAGE_HEADING);
    const end = content.indexOf("## The closing checklist (Phase 5", idx);
    return content.slice(idx, end);
  };

  it("replaces the three-stage lifecycle", () => {
    expect(content).not.toMatch(/3-stage lifecycle/);
    expect(content).not.toMatch(/never-decrease (stage|check|required)/i);
    expect(content).not.toMatch(/stage-3|stage 3/i);
  });

  it("places the section after the pairing rule and before the closing checklist", () => {
    const pairingIdx = content.indexOf(
      "## The pairing rule (Phase 4 — test-roadmap)",
    );
    const coverageIdx = content.indexOf(COVERAGE_HEADING);
    const closingIdx = content.indexOf(
      "## The closing checklist (Phase 5 — test-fix)",
    );
    expect(pairingIdx).toBeGreaterThan(-1);
    expect(coverageIdx).toBeGreaterThan(pairingIdx);
    expect(closingIdx).toBeGreaterThan(coverageIdx);
  });

  it("orders publishing coverage before adding tests up to 90%", () => {
    const section = getSection();
    expect(section).toMatch(/Publish coverage first/);
    expect(section).toContain("shipwright-coverage");
    expect(section).toContain("references/coverage-output.md");
    expect(section).toContain("**90%**");
  });

  it("defines the rising minimum: start at current, fail below, raise until 90%", () => {
    const section = getSection();
    expect(section).toMatch(/starts at the repo's current line coverage/);
    expect(section).toMatch(/fails below it/);
    expect(section).toMatch(/raises the minimum/);
  });

  it("checks it in the single test job or a coverage-check job that CI needs", () => {
    const section = getSection();
    expect(section).toMatch(/One test job/i);
    expect(section).toContain("`coverage-check` job");
    expect(section).toMatch(/`CI` lists it in `needs`/);
  });

  it("measures all layers, lcov combined by (file, line), with coverage.json exclusions", () => {
    const section = getSection();
    expect(section).toMatch(/every layer/);
    expect(section).toMatch(/`\(file, line\)` rather than summed/);
    expect(section).toContain(".shipwright/coverage.json");
  });

  it("never compares partial coverage and fails on a missing or failed report", () => {
    const section = getSection();
    expect(section).toMatch(/default branch, always run every coverage layer/);
    expect(section).toMatch(/publish a complete report/);
    expect(section).toMatch(/skip all layers and the check together/);
    expect(section).toMatch(/Never compare partial coverage/);
    expect(section).toMatch(/missing or failed report fails the check/);
  });

  it("emits no settings, never-decrease or promotion task", () => {
    expect(getSection()).toMatch(/no settings task/);
  });
});

describe("repo-config — one required check named CI", () => {
  it("recommends a single required check named `CI`", () => {
    expect(content).toMatch(
      /Required status checks\*\* — a single check named `CI`/,
    );
    expect(content).toContain("One required check: `CI`");
    expect(content).toMatch(/Later test jobs join `CI`/);
  });

  it("lets other checks stay separate only if they report on every PR", () => {
    expect(content).toMatch(/secret scanning/);
    expect(content).toMatch(/report on every PR/);
  });

  it("states the safe-skip rules", () => {
    expect(content).toMatch(/no workflow-level path filter/);
    expect(content).toMatch(/change-detection job/);
    expect(content).toMatch(/job-level `if:`/);
    expect(content).toMatch(/`CI` job uses `if: always\(\)`/);
    expect(content).toMatch(/failed or was cancelled/);
    expect(content).toMatch(/Only intentional skips pass/);
    expect(content).toMatch(/Require `CI`, not the optional jobs/);
  });

  it("includes a YAML example with a CI job that always runs and needs the other jobs", () => {
    expect(content).toMatch(
      /\n {2}CI:\n {4}needs: \[changes, test, coverage-check\]\n {4}if: always\(\)/,
    );
  });

  it("warns never to require a workflow that may not start", () => {
    expect(content).toMatch(/Never require a workflow that may not start/);
    expect(content).toMatch(/stays pending/);
  });

  it("prefers running all tests and warns about path rules skipping affected tests", () => {
    expect(content).toMatch(/Prefer running all tests/);
    expect(content).toMatch(/shared code, dependencies, build settings/);
  });

  it("warns admin-merge automation to wait for the whole workflow run", () => {
    expect(content).toMatch(/--admin/);
    expect(content).toMatch(/wait for the whole workflow run/);
    expect(content).toContain("scripts/platform-bump-gate.sh");
  });

  it("keeps advice against conversation resolution and up-to-date branches", () => {
    expect(content).toMatch(
      /Require conversation resolution before merging\*\* — \*\*no/,
    );
    expect(content).toMatch(
      /Require branches to be up to date before merging\*\* — \*\*no/,
    );
  });
});

describe("SKILL.md — pairing rule files the settings task as hitl", () => {
  let section: string;
  beforeAll(() => {
    const idx = content.indexOf("## The pairing rule (Phase 4 — test-roadmap)");
    const end = content.indexOf(COVERAGE_HEADING);
    section = content.slice(idx, end);
  });

  it("emits a settings task only when first setting up or switching to CI", () => {
    expect(section).toMatch(/first sets up, or switches to/i);
    expect(section).toMatch(
      /adding (later )?jobs to `CI`[^\n]*(none|no settings)/i,
    );
  });

  it("makes the settings task hitl: true, pending, no coding, with ## Human steps", () => {
    expect(section).toContain("`hitl: true`");
    expect(section).toContain("`status: pending`");
    expect(section).toContain("## Human steps");
    expect(section).toMatch(/no coding/i);
    expect(section).toMatch(/confirm `CI` passed/i);
  });

  it("depends on the CI task and only the work that needs the rule depends on it", () => {
    expect(section).toMatch(/`depends_on` the task that adds `CI`/);
    expect(section).toMatch(/only work that needs the new rule/i);
  });
});

describe("repo-config — approval guidance (separate identities by default)", () => {
  const branchProtection = () => {
    const idx = content.indexOf("### 1. Branch protection");
    const end = content.indexOf("#### One required check: `CI`");
    return content.slice(idx, end);
  };

  it("recommends 1 required approval from a separate identity by default", () => {
    expect(content).toMatch(/Required approving reviews\*\* — \*\*1\*\*/);
    expect(content).toMatch(/author and the reviewer as separate identities/);
    expect(content).toMatch(/GitHub App or a separate agent account can approve/);
  });

  it("no longer describes a bypass_actor as the standard", () => {
    expect(content).not.toMatch(/Required approving reviews\*\* — \*\*0/);
    expect(content).not.toMatch(/moving toward `shipwright-merge`/);
    expect(content).not.toMatch(/bypass_actor` status on the ruleset bypasses/);
    expect(content).not.toMatch(/Recommending required-review ≥1/);
  });

  it("has a More secure (optional) section", () => {
    const s = branchProtection();
    expect(s).toContain("#### More secure (optional)");
    expect(s).toMatch(/code owners/);
    expect(s).toMatch(/Dismiss stale approvals/);
    expect(s).toMatch(/most recent reviewable push/);
    expect(s).toMatch(/Never make an agent identity a bypass actor/);
  });

  it("has a Single actor (opt-in) section covering the bypass_actor model and its risks", () => {
    const s = branchProtection();
    expect(s).toContain("#### Single actor (opt-in)");
    expect(s).toMatch(/\*\*0\*\* required approvals/);
    expect(s).toMatch(/ruleset `bypass_actor`/);
    expect(s).toMatch(/review\.md` Step 10 downgrades/);
    expect(s).toContain("Verdict: APPROVE");
    expect(s).toMatch(/merge\.md` defers to native branch protection/);
    expect(s).toContain("allow_self_review");
    expect(s).toMatch(/Deadlock risk/);
  });

  it("anti-patterns warn against an agent bypass actor", () => {
    expect(content).toMatch(
      /\*\*Making an agent identity a ruleset bypass actor\.\*\*/,
    );
  });
});

describe("test-system.md — carries the same approval guidance", () => {
  const doc = readFileSync(
    join(import.meta.dir, "../../../../docs/test-readiness/test-system.md"),
    "utf-8",
  );

  it("mirrors the default and the two new sections", () => {
    expect(doc).toMatch(/Required approving reviews\*\* — \*\*1\*\*/);
    expect(doc).toContain("**More secure (optional):**");
    expect(doc).toContain("**Single actor (opt-in):**");
    expect(doc).not.toMatch(/Required approving reviews\*\* — \*\*0/);
  });
});
