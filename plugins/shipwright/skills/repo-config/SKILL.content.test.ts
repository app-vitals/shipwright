/**
 * repo-config content tests — coverage-check 3-stage branch-protection
 * pairing lifecycle (RAT-1.1).
 *
 * The existing "pairing rule" section documents a 2-stage pattern (CI job
 * lands -> dependent task enables it as required) for general workflow
 * tasks (test.yml, canary, deploy). The coverage-required-check needs a
 * third stage because raising the floor straight to a hard 90% gate would
 * instantly break every repo currently below it:
 *
 *   1. coverage CI job lands
 *   2. "coverage must not decrease" required check enabled immediately
 *      (paired task, same mechanism as the existing 2-stage pattern)
 *   3. hard >=90% required check, auto-emitted by test-roadmap once it
 *      confirms coverage_gate.line_coverage_pct >= 90 on a re-run
 *
 * A repo already >=90% at onboarding time skips stage 2 entirely and goes
 * straight to stage 3 — no wasted never-decrease-only intermediate stage.
 *
 * These tests assert the new section exists alongside (not replacing) the
 * original 2-stage table, and that its prose covers the 3-stage sequence,
 * the never-decrease-immediately concept, test-roadmap's auto-promotion
 * role, and the >=90%-skip-straight-to-hard-gate onboarding rule.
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

describe("SKILL.md — coverage-check 3-stage lifecycle section", () => {
  it("has a new section header for the coverage-check pairing lifecycle", () => {
    expect(content).toMatch(/## Coverage-check pairing \(3-stage lifecycle\)/);
  });

  it("places the new section after the existing pairing rule and before the closing checklist", () => {
    const pairingIdx = content.indexOf(
      "## The pairing rule (Phase 4 — test-roadmap)",
    );
    const coverageIdx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const closingIdx = content.indexOf(
      "## The closing checklist (Phase 5 — test-fix)",
    );
    expect(pairingIdx).toBeGreaterThan(-1);
    expect(coverageIdx).toBeGreaterThan(pairingIdx);
    expect(closingIdx).toBeGreaterThan(coverageIdx);
  });

  it("frames the section as an extension of, not a replacement for, the general 2-stage pattern", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    expect(section).toMatch(/extends?/i);
    expect(section).toMatch(/2-stage/);
  });

  it("documents all three stages: job lands, never-decrease required, hard-90%-required", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    expect(section).toMatch(/coverage CI job lands/i);
    expect(section).toMatch(/never-decrease/i);
    expect(section).toMatch(
      /hard-90%-required|hard.*90%.*required|hard ≥?>=?\s*90%/i,
    );
  });

  it("states the never-decrease check is required immediately, mirroring the existing pairing pattern", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    expect(section).toMatch(/immediately/i);
  });

  it("names test-roadmap as the component that auto-emits the promotion task on gap closure", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    expect(section).toContain("test-roadmap");
    expect(section).toMatch(/auto(?:matic(?:ally)?|-emit|matically emits?)/i);
  });

  it("references the coverage_gate.line_coverage_pct >= 90 detection condition", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    expect(section).toContain("line_coverage_pct");
    expect(section).toMatch(/>=\s*90|≥\s*90/);
  });

  it("documents that a null (not reporting) line_coverage_pct never promotes", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    expect(section).toMatch(/`null`[^|]*not reporting[^|]*never counts/);
  });

  it("states promotion happens without manual intervention", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    expect(section).toMatch(
      /no manual (step|intervention)|without manual intervention/i,
    );
  });

  it("documents the >=90%-at-onboarding skip rule directly to the hard gate", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    const mentionsSkip = /skip/i.test(section);
    const mentionsOnboarding = /onboard/i.test(section);
    const mentionsDirectlyToHardGate =
      /directly|straight/i.test(section) &&
      /hard gate|hard.*90%/i.test(section);
    expect(mentionsSkip).toBe(true);
    expect(mentionsOnboarding).toBe(true);
    expect(mentionsDirectlyToHardGate).toBe(true);
  });

  it("clarifies the never-decrease stage is unnecessary when already at or above 90%", () => {
    const idx = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
    const section = content.slice(idx, idx + 2500);
    expect(section).toMatch(/unnecessar(?:y|ily)/i);
  });
});

describe("repo-config — CI publishes shipwright-coverage lifecycle step", () => {
  const getSection = () =>
    content.slice(
      content.indexOf("## Coverage-check pairing (3-stage lifecycle)"),
    );

  it("lists publishing the artifact as the first lifecycle step, before stage 1", () => {
    const section = getSection();
    const publish = section.indexOf("| 0. CI publishes `shipwright-coverage`");
    const neverDecrease = section.indexOf("| 1. Coverage CI job lands");
    expect(publish).toBeGreaterThan(-1);
    expect(publish).toBeLessThan(neverDecrease);
  });

  it("references coverage-output.md for the contract", () => {
    expect(getSection()).toContain("references/coverage-output.md");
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
      /\n {2}CI:\n {4}needs: \[changes, test, coverage\]\n {4}if: always\(\)/,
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
    const end = content.indexOf(
      "## Coverage-check pairing (3-stage lifecycle)",
    );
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
