import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { computeCoverageGate } from "../../scripts/check-coverage-gate";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");
const TEMPLATE_PATH = join(
  import.meta.dir,
  "..",
  "..",
  "assets",
  "templates",
  "test-readiness-plan.md.tmpl",
);

let content: string;
let templateContent: string;

beforeAll(() => {
  if (existsSync(SKILL_MD_PATH)) {
    content = readFileSync(SKILL_MD_PATH, "utf-8");
  } else {
    content = "";
  }
  templateContent = existsSync(TEMPLATE_PATH)
    ? readFileSync(TEMPLATE_PATH, "utf-8")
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
  it("has frontmatter with name: test-roadmap", () => {
    expect(content).toContain("name: test-roadmap");
  });

  it("has frontmatter with a description field", () => {
    expect(content).toMatch(/^description:/m);
  });
});

describe("SKILL.md — E2E classification guardrail", () => {
  it("mentions the E2E classification guardrail in the Process section", () => {
    expect(content).toContain("E2E classification guardrail");
  });

  it("references test-system.md's Classifying a new test section", () => {
    expect(content).toContain("test-system.md");
    expect(content).toContain("Classifying a new test");
  });

  it("states that tasks with layer: e2e must be verified against the classification rule", () => {
    const hasE2eCheck =
      content.includes("layer: e2e") &&
      (content.includes("verify") ||
        content.includes("Verify") ||
        content.includes("check"));
    expect(hasE2eCheck).toBe(true);
  });

  it("mentions that e2e tasks must exercise a real browser", () => {
    expect(content).toContain("multi-step browser flow");
  });

  it("requires downgrading non-browser flows to integration or smoke", () => {
    const hasDowngrade =
      (content.includes("downgrade") ||
        content.includes("Downgrade") ||
        content.includes("downgraded")) &&
      (content.includes("integration") || content.includes("smoke"));
    expect(hasDowngrade).toBe(true);
  });

  it("mentions explaining the downgrade reason in a note", () => {
    const hasNote =
      content.includes("note") ||
      content.includes("Note") ||
      content.includes("explain") ||
      content.includes("Explain");
    expect(hasNote).toBe(true);
  });
});

describe("SKILL.md — Speed delta leads with the aggregate-vs-budget number", () => {
  it("has a Speed delta bullet in section 3 (The gap)", () => {
    expect(content).toMatch(/\*\*Speed delta\*\*/);
  });

  it("leads with aggregate-vs-budget rather than per-layer p95 alone", () => {
    const speedDeltaIdx = content.indexOf("**Speed delta**");
    expect(speedDeltaIdx).toBeGreaterThan(-1);
    const bulletEnd = content.indexOf("\n", speedDeltaIdx + 400);
    const bullet = content.slice(
      speedDeltaIdx,
      bulletEnd === -1 ? content.length : bulletEnd,
    );
    expect(bullet).toMatch(/aggregate/i);
    expect(bullet).toMatch(/budget/i);
  });

  it("includes per-layer p95 only when Tier 2 was actually triggered", () => {
    const speedDeltaIdx = content.indexOf("**Speed delta**");
    const bulletEnd = content.indexOf("\n\n", speedDeltaIdx);
    const bullet = content.slice(
      speedDeltaIdx,
      bulletEnd === -1 ? content.length : bulletEnd,
    );
    expect(bullet).toMatch(/Tier 2|Tier-2/);
    expect(bullet).toMatch(/triggered/i);
  });
});

describe("SKILL.md — Mandatory M1 task rescoped to the Tier-1-breach gate", () => {
  it("has a Mandatory M1 task bullet about carried-forward measurement-only items", () => {
    const hasBullet =
      /Mandatory M1 task/i.test(content) &&
      /carried forward/i.test(content) &&
      /measurement-only/i.test(content);
    expect(hasBullet).toBe(true);
  });

  it("gates the mandatory M1 escalation on an actual Tier-1 budget breach via speed-budgets' escalation formula", () => {
    const bulletIdx = content.indexOf(
      "Mandatory M1 task — carried-forward measurement-only items",
    );
    expect(bulletIdx).toBeGreaterThan(-1);
    const section = content.slice(bulletIdx, bulletIdx + 800);
    expect(section).toMatch(/Tier[\s-]?1/i);
    expect(section).toMatch(/budget breach/i);
    expect(section).toContain("speed-budgets");
    expect(section).toMatch(/escalation formula/i);
  });

  it("does not gate mandatory M1 escalation on a bare 3-or-more-cycles count", () => {
    const bulletIdx = content.indexOf(
      "Mandatory M1 task — carried-forward measurement-only items",
    );
    const section = content.slice(bulletIdx, bulletIdx + 800);
    const hasBareCycleCountGate =
      /\b3\b[^.]*consecutive|\bconsecutive\b[^.]*\b3\b/i.test(section);
    expect(hasBareCycleCountGate).toBe(false);
  });
});

describe("SKILL.md — Output structure mentions the Coverage Gate block", () => {
  it("describes a Coverage Gate block ahead of the six numbered sections", () => {
    const outputIdx = content.indexOf("## Output structure");
    expect(outputIdx).toBeGreaterThan(-1);
    const section = content.slice(outputIdx, outputIdx + 700);
    expect(section).toContain("## Coverage Gate");
    expect(section).toContain("check-coverage-gate.ts");
  });
});

describe("SKILL.md — coverage_gate Process step invokes the CLI script", () => {
  function coverageGateStepSection(): string {
    const idx = content.indexOf("Compute the coverage_gate block by invoking");
    const nextStepIdx = content.indexOf(
      "9. **Auto-emit the stage-3 coverage-promotion task",
    );
    expect(idx).toBeGreaterThan(-1);
    expect(nextStepIdx).toBeGreaterThan(idx);
    return content.slice(idx, nextStepIdx);
  }

  it("has a numbered Process step invoking the plugin-root scripts/check-coverage-gate.ts", () => {
    const section = coverageGateStepSection();
    expect(section).toContain("scripts/check-coverage-gate.ts");
  });

  it("states the script computes verdict itself — the agent does not hand-compute it", () => {
    const section = coverageGateStepSection();
    expect(section).toMatch(/never\s+hand-compute the verdict/i);
    expect(section).toMatch(/does not compose\s+"READY"\/"BLOCKED"/i);
  });

  it("mirrors test-migration Step 4c's sourcing mechanism for featurePct/linePct", () => {
    const section = coverageGateStepSection();
    expect(section).toContain("Step 4c");
    expect(section).toContain("test-migration/SKILL.md");
    expect(section).toMatch(/mirrors that step's\s+mechanism exactly/i);
  });

  it("sources linePct from the coverage-summary.ts reader, not the CI log", () => {
    const section = coverageGateStepSection();
    expect(section).toContain("linePct");
    expect(section).toContain(
      `bun run "\${CLAUDE_PLUGIN_ROOT}/scripts/coverage-summary.ts"`,
    );
    expect(section).not.toContain(
      "bun run plugins/shipwright/scripts/coverage-summary.ts",
    );
    expect(section).toContain("lines.covered / lines.total");
    expect(section).toContain("not_reporting");
    expect(section).not.toContain("`Test` step");
    expect(section).not.toContain("Lines:");
  });

  it("sources branchPct from the same reader result, unmeasured as null and non-blocking", () => {
    const section = coverageGateStepSection().replace(/\s+/g, " ");
    expect(section).toContain("branchPct");
    expect(section).toContain("branches.covered / branches.total");
    expect(section).toContain("no second call");
    expect(section).toContain("branchPct: null");
    expect(section).toContain("does not block");
    expect(section).toContain("`not measured`");
  });

  it("sources featurePct from test-inventory.md's feature_coverage_pct", () => {
    const section = coverageGateStepSection();
    expect(section).toContain("featurePct");
    expect(section).toContain("feature_coverage_pct");
    expect(section).toContain("test-inventory.md");
  });

  it("routes not_reporting to the script as linePct null, not to the refusal rule", () => {
    const section = coverageGateStepSection();
    expect(section).toContain("linePct: null");
    expect(section).toMatch(/not_reporting.{0,40}not.{0,10}abort/s);
    expect(section).toContain("line coverage not reporting");
    expect(section).toContain("step 9b");
    expect(section).not.toMatch(
      /not_reporting` result means the input is unavailable/,
    );
    expect(section).not.toMatch(
      /reader returns `not_reporting`, or\s+`test-inventory/,
    );
  });

  it("states never to guess a missing coverage input", () => {
    const section = coverageGateStepSection();
    expect(section).toMatch(/never guess/i);
  });

  it("documents rendering the verdict verbatim, not paraphrased", () => {
    const section = coverageGateStepSection();
    expect(section).toMatch(/verbatim/i);
    expect(section).toMatch(/do not paraphrase/i);
  });
});

describe("SKILL.md — refuses to write test-readiness-plan.md on script failure", () => {
  function coverageGateStepSection(): string {
    const idx = content.indexOf("Compute the coverage_gate block by invoking");
    const nextStepIdx = content.indexOf(
      "9. **Auto-emit the stage-3 coverage-promotion task",
    );
    expect(idx).toBeGreaterThan(-1);
    expect(nextStepIdx).toBeGreaterThan(idx);
    return content.slice(idx, nextStepIdx);
  }

  it("has an explicit abort instruction naming test-readiness-plan.md", () => {
    const section = coverageGateStepSection();
    expect(section).toMatch(/Abort if the script call fails/i);
    expect(section).toContain("test-readiness-plan.md");
  });

  it("covers a nonzero exit code as a failure trigger", () => {
    const section = coverageGateStepSection();
    expect(section).toMatch(/exits nonzero/i);
  });

  it("covers malformed / non-JSON stdout as a failure trigger", () => {
    const section = coverageGateStepSection();
    expect(section).toMatch(/not valid JSON/i);
  });

  it("covers a missing/inconsistent field as a failure trigger", () => {
    const section = coverageGateStepSection();
    expect(section).toMatch(/missing\/null/i);
    expect(section).toMatch(/inconsistent/i);
  });

  it("mirrors the existing 'Abort if any missing' failure-mode language used elsewhere in the pipeline", () => {
    const section = coverageGateStepSection();
    expect(section).toMatch(
      /mirrors\s+Process step 1's\s+"Abort if any missing"/i,
    );
  });
});

describe("SKILL.md — template placeholders wired from the script output", () => {
  it("lists all ten Coverage Gate placeholders in the render step", () => {
    const renderIdx = content.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal ${CLAUDE_PLUGIN_ROOT} placeholder in asserted skill text, not JS interpolation
      "10. Load `${CLAUDE_PLUGIN_ROOT}/assets/templates/test-readiness-plan.md.tmpl`",
    );
    expect(renderIdx).toBeGreaterThan(-1);
    const section = content.slice(renderIdx, renderIdx + 900);
    for (const placeholder of [
      "{{FEATURE_COVERAGE_PCT}}",
      "{{FEATURE_COVERAGE_SOURCE}}",
      "{{LINE_COVERAGE_PCT}}",
      "{{LINE_COVERAGE_SOURCE}}",
      "{{BRANCH_COVERAGE_PCT}}",
      "{{BRANCH_COVERAGE_SOURCE}}",
      "{{COVERAGE_VERDICT}}",
      "{{FEATURE_TARGET}}",
      "{{LINE_TARGET}}",
      "{{BRANCH_TARGET}}",
    ]) {
      expect(section).toContain(placeholder);
    }
  });
});

describe("SKILL.md — feature-coverage gaps sequenced ahead of line-coverage filler", () => {
  function step5Section(): string {
    const idx = content.indexOf(
      "5. Generate the task list by walking the migration buckets",
    );
    const nextStepIdx = content.indexOf("6. **Apply the pairing rule**");
    expect(idx).toBeGreaterThan(-1);
    expect(nextStepIdx).toBeGreaterThan(idx);
    return content.slice(idx, nextStepIdx);
  }

  it("states that within a milestone, feature-coverage-closing tasks are sequenced ahead of line-coverage filler tasks", () => {
    const section = step5Section();
    expect(section).toMatch(/feature-coverage/i);
    expect(section).toMatch(/ahead of/i);
    expect(section).toMatch(/line-coverage/i);
    expect(section).toMatch(/filler/i);
  });

  it("scopes the sequencing rule to when both gap types coexist in the same milestone", () => {
    const section = step5Section();
    expect(section).toMatch(/same milestone/i);
    expect(section).toMatch(/both/i);
  });

  it("reinforces the sequencing rule in Failure modes to avoid", () => {
    const failureModesIdx = content.indexOf("## Failure modes to avoid");
    expect(failureModesIdx).toBeGreaterThan(-1);
    const section = content.slice(failureModesIdx);
    expect(section).toMatch(
      /line-coverage filler task ahead of a feature-coverage-closing task/i,
    );
  });
});

describe("SKILL.md — step 6 cross-references the 3rd auto-emitted coverage-pairing stage", () => {
  function step6Section(): string {
    const idx = content.indexOf("6. **Apply the pairing rule**");
    const nextStepIdx = content.indexOf(
      "7. **Apply the E2E classification guardrail**",
    );
    expect(idx).toBeGreaterThan(-1);
    expect(nextStepIdx).toBeGreaterThan(idx);
    return content.slice(idx, nextStepIdx);
  }

  it("mentions the coverage-check pairing has a 3rd, auto-emitted stage", () => {
    const section = step6Section();
    expect(section).toMatch(/3(?:rd|-stage)/i);
    expect(section).toMatch(/auto-emit/i);
  });

  it("references repo-config/SKILL.md's Coverage-check pairing (3-stage lifecycle) section", () => {
    const section = step6Section();
    expect(section).toContain("repo-config/SKILL.md");
    expect(section).toContain("Coverage-check pairing (3-stage lifecycle)");
  });
});

describe("SKILL.md — Process step 9 auto-emits the stage-3 coverage-promotion task", () => {
  function step9Section(): string {
    const idx = content.indexOf(
      "9. **Auto-emit the stage-3 coverage-promotion task",
    );
    const nextStepIdx = content.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal ${CLAUDE_PLUGIN_ROOT} placeholder in asserted skill text, not JS interpolation
      "10. Load `${CLAUDE_PLUGIN_ROOT}/assets/templates/test-readiness-plan.md.tmpl`",
    );
    expect(idx).toBeGreaterThan(-1);
    expect(nextStepIdx).toBeGreaterThan(idx);
    return content.slice(idx, nextStepIdx);
  }

  it("exists as a numbered Process step between the coverage_gate step and the template-render step", () => {
    const coverageGateIdx = content.indexOf(
      "Compute the coverage_gate block by invoking",
    );
    const step9Idx = content.indexOf(
      "9. **Auto-emit the stage-3 coverage-promotion task",
    );
    const step10Idx = content.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal ${CLAUDE_PLUGIN_ROOT} placeholder in asserted skill text, not JS interpolation
      "10. Load `${CLAUDE_PLUGIN_ROOT}/assets/templates/test-readiness-plan.md.tmpl`",
    );
    expect(coverageGateIdx).toBeGreaterThan(-1);
    expect(step9Idx).toBeGreaterThan(coverageGateIdx);
    expect(step10Idx).toBeGreaterThan(step9Idx);
  });

  it("gates emission on coverage_gate.line_coverage_pct >= 90 (only emitted when the gate closes)", () => {
    const section = step9Section();
    expect(section).toContain("line_coverage_pct");
    expect(section).toMatch(/>=\s*90|≥\s*90/);
  });

  it("does not promote when line_coverage_pct is null (not reporting)", () => {
    const section = step9Section();
    expect(section).toMatch(/`null`.{0,40}not reporting/s);
    expect(section).toMatch(/no promotion task/i);
  });

  it("does not emit a promotion task when line_coverage_pct < 90", () => {
    const section = step9Section();
    expect(section).toMatch(/<\s*90/);
    expect(section).toMatch(/no promotion task|nothing to do/i);
  });

  it("states the never-decrease check (stage 2) remains the active gate below 90%", () => {
    const section = step9Section();
    expect(section).toMatch(/never-decrease/i);
    expect(section).toMatch(/still the active gate|remains the active gate/i);
  });

  it("follows the existing auto-pairing emission mechanism with no manual trigger step", () => {
    const section = step9Section();
    expect(section).toMatch(/auto-pairing/i);
    expect(section).toMatch(/no manual (step|trigger)/i);
  });

  it("requires a dedup/already-filed check before emitting, to stay idempotent across re-runs", () => {
    const section = step9Section();
    expect(section).toMatch(/already been filed|already filed|already exists/i);
    expect(section).toMatch(/idempoten/i);
  });

  it("reuses step 4's existing paginated task-store query result set for the dedup scan", () => {
    const section = step9Section();
    expect(section).toMatch(/step 4/i);
    expect(section).toMatch(/scan/i);
  });

  it("skips emission (no duplicate row) when a matching stage-3 promotion task is found", () => {
    const section = step9Section();
    expect(section).toMatch(/skip/i);
    expect(section).toMatch(/duplicate/i);
  });

  it("emits exactly one new T-NNN row into Milestone 1 with bucket: infra when the gate closes", () => {
    const section = step9Section();
    expect(section).toMatch(/exactly one/i);
    expect(section).toContain("T-NNN");
    expect(section).toMatch(/Milestone 1/);
    expect(section).toContain("bucket: infra");
  });

  it("wires depends_on the stage-2 never-decrease task, mirroring step 6's pairing depends_on mechanism", () => {
    const section = step9Section();
    expect(section).toContain("depends_on");
    expect(section).toMatch(/never-decrease/i);
    expect(section).toMatch(/step 6/i);
  });

  it("emits the stage-3 row with no depends_on when the scan finds no stage-2 task (onboarding-skip rule applied)", () => {
    const section = step9Section();
    expect(section).toMatch(/onboarding-skip/i);
    expect(section).toMatch(/no stage-2 task is found|no depends_on/i);
  });
});

describe("SKILL.md — Failure modes to avoid covers the stage-3 promotion task", () => {
  function failureModesSection(): string {
    const idx = content.indexOf("## Failure modes to avoid");
    expect(idx).toBeGreaterThan(-1);
    return content.slice(idx);
  }

  it("warns against refiling the stage-3 promotion task on every re-run once already emitted", () => {
    const section = failureModesSection();
    const hasBullet =
      /refile/i.test(section) &&
      /stage-3|promotion task/i.test(section) &&
      /already/i.test(section);
    expect(hasBullet).toBe(true);
  });

  it("warns against emitting the stage-3 promotion task before the gate has actually closed", () => {
    const section = failureModesSection();
    const hasBullet =
      /before the gate/i.test(section) &&
      /(closed|closes)/i.test(section) &&
      /90/.test(section);
    expect(hasBullet).toBe(true);
  });
});

describe("test-readiness-plan.md.tmpl — file exists and has content", () => {
  it("file exists", () => {
    expect(existsSync(TEMPLATE_PATH)).toBe(true);
  });

  it("is non-empty", () => {
    expect(templateContent.length).toBeGreaterThan(200);
  });
});

describe("test-readiness-plan.md.tmpl — Coverage Gate section", () => {
  it("has a Coverage Gate section header before section 1", () => {
    const headerIdx = templateContent.indexOf("## Coverage Gate");
    const section1Idx = templateContent.indexOf("## 1. Where we are now");
    expect(headerIdx).toBeGreaterThan(-1);
    expect(section1Idx).toBeGreaterThan(-1);
    expect(headerIdx).toBeLessThan(section1Idx);
  });

  it("has placeholders for every coverage_gate field plus all three targets", () => {
    for (const placeholder of [
      "{{FEATURE_COVERAGE_PCT}}",
      "{{FEATURE_COVERAGE_SOURCE}}",
      "{{LINE_COVERAGE_PCT}}",
      "{{LINE_COVERAGE_SOURCE}}",
      "{{BRANCH_COVERAGE_PCT}}",
      "{{BRANCH_COVERAGE_SOURCE}}",
      "{{COVERAGE_VERDICT}}",
      "{{FEATURE_TARGET}}",
      "{{LINE_TARGET}}",
      "{{BRANCH_TARGET}}",
    ]) {
      expect(templateContent).toContain(placeholder);
    }
  });

  it("references check-coverage-gate.ts as the source of the rendered verdict", () => {
    const headerIdx = templateContent.indexOf("## Coverage Gate");
    const section = templateContent.slice(headerIdx, headerIdx + 600);
    expect(section).toContain("check-coverage-gate.ts");
  });
});

describe("test-readiness-plan.md.tmpl — template substitution fixture (CGT-1.2 output wiring)", () => {
  it("fills all ten Coverage Gate placeholders from a sample computeCoverageGate() output", () => {
    const gate = computeCoverageGate({
      featurePct: 92,
      featureSource: "docs/test-readiness/test-inventory.md",
      linePct: 95,
      lineSource: "CI run https://example.invalid/run/1 @ abc1234",
      branchPct: 83,
      branchSource: "CI run https://example.invalid/run/1 @ abc1234",
    });

    const headerIdx = templateContent.indexOf("## Coverage Gate");
    const section1Idx = templateContent.indexOf("## 1. Where we are now");
    const coverageGateBlock = templateContent.slice(headerIdx, section1Idx);

    const filled = coverageGateBlock
      .replaceAll("{{FEATURE_COVERAGE_PCT}}", String(gate.feature_coverage_pct))
      .replaceAll("{{FEATURE_COVERAGE_SOURCE}}", gate.feature_coverage_source)
      .replaceAll("{{LINE_COVERAGE_PCT}}", `${gate.line_coverage_pct}%`)
      .replaceAll("{{LINE_COVERAGE_SOURCE}}", gate.line_coverage_source)
      .replaceAll("{{COVERAGE_VERDICT}}", gate.verdict)
      .replaceAll("{{FEATURE_TARGET}}", String(gate.targets.feature))
      .replaceAll("{{LINE_TARGET}}", String(gate.targets.line))
      .replaceAll("{{BRANCH_COVERAGE_PCT}}", `${gate.branch_coverage_pct}%`)
      .replaceAll("{{BRANCH_COVERAGE_SOURCE}}", gate.branch_coverage_source)
      .replaceAll("{{BRANCH_TARGET}}", String(gate.targets.branch));

    expect(filled).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(filled).toContain("Branch coverage | 83% (target 80%)");
    expect(filled).toContain("92% (target 90%)");
    expect(filled).toContain("95% (target 90%)");
    expect(filled).toContain("docs/test-readiness/test-inventory.md");
    expect(filled).toContain("CI run https://example.invalid/run/1 @ abc1234");
    expect(filled).toContain("READY");
  });

  it("renders a null line_coverage_pct as 'not reporting' with the BLOCKED verdict", () => {
    const gate = computeCoverageGate({
      featurePct: 92,
      featureSource: "docs/test-readiness/test-inventory.md",
      linePct: null,
      lineSource: "no shipwright-coverage artifact",
    });
    const headerIdx = templateContent.indexOf("## Coverage Gate");
    const section1Idx = templateContent.indexOf("## 1. Where we are now");
    const filled = templateContent
      .slice(headerIdx, section1Idx)
      .replaceAll(
        "{{LINE_COVERAGE_PCT}}",
        gate.line_coverage_pct === null
          ? "not reporting"
          : `${gate.line_coverage_pct}%`,
      );
    expect(filled).toContain("Line coverage | not reporting (target");
    expect(gate.verdict).toBe("BLOCKED: line coverage not reporting");
  });

  it("renders a null branch_coverage_pct as 'not measured' without blocking", () => {
    const gate = computeCoverageGate({
      featurePct: 92,
      featureSource: "docs/test-readiness/test-inventory.md",
      linePct: 95,
      lineSource: "CI run https://example.invalid/run/3 @ 0a1b2c3",
    });
    const headerIdx = templateContent.indexOf("## Coverage Gate");
    const section1Idx = templateContent.indexOf("## 1. Where we are now");
    const filled = templateContent
      .slice(headerIdx, section1Idx)
      .replaceAll(
        "{{BRANCH_COVERAGE_PCT}}",
        gate.branch_coverage_pct === null
          ? "not measured"
          : `${gate.branch_coverage_pct}%`,
      )
      .replaceAll("{{BRANCH_COVERAGE_SOURCE}}", gate.branch_coverage_source)
      .replaceAll("{{BRANCH_TARGET}}", String(gate.targets.branch));
    expect(filled).toContain(
      "Branch coverage | not measured (target 80%) — source: not measured",
    );
    expect(gate.verdict).toBe("READY");
  });

  it("renders a BLOCKED verdict verbatim (not paraphrased) when a gate fails", () => {
    const gate = computeCoverageGate({
      featurePct: 70,
      featureSource: "docs/test-readiness/test-inventory.md",
      linePct: 95,
      lineSource: "CI run https://example.invalid/run/2 @ def5678",
    });

    const headerIdx = templateContent.indexOf("## Coverage Gate");
    const section1Idx = templateContent.indexOf("## 1. Where we are now");
    const coverageGateBlock = templateContent.slice(headerIdx, section1Idx);

    const filled = coverageGateBlock.replaceAll(
      "{{COVERAGE_VERDICT}}",
      gate.verdict,
    );

    expect(gate.verdict).toContain("BLOCKED");
    expect(filled).toContain(gate.verdict);
  });
});

describe("SKILL.md — step 9b emits the publish-coverage-artifact task", () => {
  const step = () =>
    content
      .slice(content.indexOf("9b."), content.indexOf("\n10. Load"))
      .replace(/\s+/g, " ");

  it("emits the publish task on not_reporting", () => {
    expect(step()).toContain("not_reporting");
    expect(step()).toContain(
      "Publish the shipwright-coverage artifact from CI",
    );
  });

  it("body tells the implementer to create a starter exclusion file the gate reads", () => {
    expect(step()).toContain(".shipwright/coverage.json");
    expect(step()).toContain("`maxExcludedPct` set to a conservative `5`");
    expect(step()).toContain("empty `excludePrefixes` and `excludeSubstrings`");
    expect(step()).toContain("gate must read this file");
  });

  it("emits nothing when the repo is reporting", () => {
    expect(step()).toContain("emit nothing");
  });

  it("body covers upload step, reporter command and default-branch check", () => {
    expect(step()).toContain("upload step");
    expect(step()).toContain("native reporter command");
    expect(step()).toContain("pushes to the default branch");
    expect(step()).toContain("references/coverage-output.md");
  });
});

describe("SKILL.md — all-layer coverage in M1 naming and CI-split tasks", () => {
  const m1 = () =>
    content.slice(
      content.indexOf("**Mandatory M1 task — naming convention"),
      content.indexOf("**Mandatory M1 task — carried-forward"),
    );

  it("requires runner exclusions not to change what the artifact measures", () => {
    expect(m1()).toContain(
      "never what the `shipwright-coverage` artifact measures",
    );
    expect(m1()).toContain("emits its own lcov report");
    expect(m1()).toContain("contains every layer");
  });

  it("requires a before/after measured files/lines comparison", () => {
    expect(m1()).toContain("before/after coverage comparison");
  });

  it("applies the same requirement to the CI-pipeline-split task", () => {
    expect(m1()).toContain("**CI-pipeline-split task:**");
  });

  it("cites coverage-output.md rather than restating it", () => {
    expect(m1()).toContain("references/coverage-output.md");
  });
});

describe("SKILL.md — step 6 emits the settings task as hitl only on CI setup/switch", () => {
  let section: string;
  beforeAll(() => {
    const idx = content.indexOf("6. **Apply the pairing rule**");
    section = content.slice(idx, content.indexOf("7. **Apply the E2E"));
  });

  it("emits it only when first setting up or switching to CI", () => {
    expect(section).toMatch(/first sets up, or switches to/i);
    expect(section).toMatch(
      /adding (later )?jobs to `CI`[^\n]*(none|no settings)/i,
    );
  });

  it("makes it hitl: true, pending, with ## Human steps and no coding", () => {
    expect(section).toContain("`hitl: true`");
    expect(section).toContain("## Human steps");
    expect(section).toMatch(/no coding/i);
  });
});
