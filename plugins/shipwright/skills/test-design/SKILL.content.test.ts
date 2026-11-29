import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");
const SPEED_BUDGETS_SKILL_MD_PATH = join(
  import.meta.dir,
  "..",
  "speed-budgets",
  "SKILL.md",
);

let content: string;
let speedBudgetsContent: string;

beforeAll(() => {
  content = existsSync(SKILL_MD_PATH)
    ? readFileSync(SKILL_MD_PATH, "utf-8")
    : "";
  speedBudgetsContent = existsSync(SPEED_BUDGETS_SKILL_MD_PATH)
    ? readFileSync(SPEED_BUDGETS_SKILL_MD_PATH, "utf-8")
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
  it("has frontmatter with name: test-design", () => {
    expect(content).toContain("name: test-design");
  });

  it("has frontmatter with a description field", () => {
    expect(content).toMatch(/^description:/m);
  });
});

describe("SKILL.md — Step 6: default CI shape is one test job", () => {
  let step6: string;
  beforeAll(() => {
    const a = content.indexOf("### Step 6");
    const b = content.indexOf("### Step 7");
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    step6 = content.slice(a, b);
  });

  it("defaults to one test job for unit, integration and smoke", () => {
    expect(step6).toMatch(/ONE test job/);
    expect(step6).toMatch(/unit, integration and smoke/);
  });

  it("no longer defaults to one job per layer", () => {
    expect(step6).not.toContain("unit-all");
    expect(step6).not.toContain("integration-all");
    expect(step6).not.toContain("smoke-all");
    expect(step6).not.toMatch(/default CI shape is \*\*one job per layer/);
  });

  it("keeps the 15-minute budget and the over-50%-twice per-layer measurement, as investigation only", () => {
    expect(step6).toContain("15-minute budget");
    expect(step6).toMatch(/over 50%[^.]*twice/);
    expect(step6).toMatch(/does not by itself justify a split/);
  });

  it("splits only when over budget and measurements show meaningful savings, keeping the 2x overhead test", () => {
    expect(step6).toMatch(/too long against the 15-minute budget/);
    expect(step6).toMatch(/measurements show the split saves/);
    expect(step6).toMatch(/2x/);
    expect(step6).toMatch(/overhead/i);
    expect(step6).toMatch(/checkout\+setup\+install/);
    expect(step6).toMatch(/container init/i);
  });

  it("does not treat flake/slowness history as a reason to split on its own", () => {
    expect(step6).toMatch(/not a reason to split on their own/);
    expect(step6).toMatch(/fix those tests first/);
    expect(step6).not.toMatch(/Documented flake\/slowness history/);
  });

  it("split jobs follow safe-skip rules and the all-layer coverage contract; existing splits need not merge", () => {
    expect(step6).toMatch(/safe-skip rules/);
    expect(step6).toContain("references/coverage-output.md");
    expect(step6).toMatch(/already have separate jobs need not merge/);
  });
});

describe("SKILL.md — Step 10: branch protection", () => {
  let step10: string;
  beforeAll(() => {
    const a = content.indexOf("### Step 10");
    const b = content.indexOf("### Step 11");
    step10 = content.slice(a, b);
  });

  it("points required status checks at the single `CI` check", () => {
    expect(step10).toContain("the single `CI` check");
  });

  it("does not list conversation resolution", () => {
    expect(step10).not.toMatch(/conversation resolution/i);
  });
});

describe("SKILL.md — Failure modes: Phase 2 recommendations are estimates, not verified coverage facts", () => {
  let failureModesIdx: number;
  let section: string;

  beforeAll(() => {
    failureModesIdx = content.indexOf("## Failure modes to avoid");
    section = content.slice(failureModesIdx);
  });

  it("has a failure-mode bullet placed right after the 'Don't look at existing tests' bullet", () => {
    expect(failureModesIdx).toBeGreaterThan(-1);
    const dontLookIdx = content.indexOf(
      "Don't look at existing tests.",
      failureModesIdx,
    );
    expect(dontLookIdx).toBeGreaterThan(-1);
    const nextBulletIdx = content.indexOf("\n- **", dontLookIdx);
    expect(nextBulletIdx).toBeGreaterThan(-1);
    const bulletSection = content.slice(dontLookIdx, nextBulletIdx);
    expect(bulletSection.length).toBeGreaterThan(0);
  });

  it("warns that recommendations describe target state, not verified existing coverage, since this phase never reads existing tests", () => {
    const hasEstimateFramingLanguage =
      /\brecommend(ation)?s?\b/i.test(section) &&
      (/\bestimate\b/i.test(section) || /\btarget state\b/i.test(section)) &&
      /\bnot\b.*\b(a )?(verified|confirmed) fact\b/i.test(section);
    expect(hasEstimateFramingLanguage).toBe(true);
  });

  it("instructs downstream consumers to verify actual coverage against the working tree before trusting it", () => {
    const hasVerifyAgainstWorkingTree =
      /\bverify\b/i.test(section) && /\bworking tree\b/i.test(section);
    expect(hasVerifyAgainstWorkingTree).toBe(true);
  });

  it("names at least one downstream consumer phase/actor (Phase 3, Phase 4, or a task implementer) that must do the verification", () => {
    const namesDownstreamConsumer =
      /Phase 3/.test(section) ||
      /Phase 4/.test(section) ||
      /implement(ing|er)?/i.test(section);
    expect(namesDownstreamConsumer).toBe(true);
  });

  it("does not name a specific repo or use dated/cycle-specific framing", () => {
    expect(/this cycle/i.test(section)).toBe(false);
  });
});

describe("speed-budgets/SKILL.md — cross-references test-design Step 6 rule instead of duplicating it", () => {
  it("references test-design/SKILL.md", () => {
    expect(speedBudgetsContent).toContain("test-design");
  });

  it("points to Step 6 or the threshold rule specifically, not just the file name", () => {
    const hasSpecificPointer =
      speedBudgetsContent.includes("Step 6") ||
      /threshold/i.test(speedBudgetsContent);
    expect(hasSpecificPointer).toBe(true);
  });

  it("does not duplicate the three threshold conditions' prose (no '2x' overhead language here)", () => {
    const parallelSectionIdx = speedBudgetsContent.indexOf(
      "Why parallelization is prescribed, not assumed",
    );
    expect(parallelSectionIdx).toBeGreaterThan(-1);
    const nextSectionIdx = speedBudgetsContent.indexOf(
      "\n## ",
      parallelSectionIdx,
    );
    const section = speedBudgetsContent.slice(
      parallelSectionIdx,
      nextSectionIdx === -1 ? undefined : nextSectionIdx,
    );
    const hasDuplicatedOverheadProse =
      (section.includes("2x") || section.includes("2×")) &&
      /overhead/i.test(section);
    expect(hasDuplicatedOverheadProse).toBe(false);
  });
});

describe("test-design — Step 6 records the coverage report path and upload step", () => {
  it("records the native report path and the shipwright-coverage upload step", () => {
    const step6 = content.slice(
      content.indexOf("### Step 6"),
      content.indexOf("### Step 7"),
    );
    expect(step6).toContain("Coverage report path and upload step");
    expect(step6).toContain("shipwright-coverage");
    expect(step6).toContain("references/coverage-output.md");
  });
});

describe("test-system.md.tmpl — coverage fields", () => {
  const template = readFileSync(
    join(import.meta.dir, "..", "..", "assets", "templates", "test-system.md.tmpl"),
    "utf-8",
  );

  it("has a **Coverage toolchain:** field and a report-path field", () => {
    expect(template).toContain("**Coverage toolchain:**");
    expect(template).toContain("**Coverage report path:**");
  });
});

describe("SKILL.md — Step 7 all-layer coverage", () => {
  const step7 = () =>
    content.slice(
      content.indexOf("### Step 7"),
      content.indexOf("### Step 8"),
    );

  it("measures the single floor across all layers and publishes all-layer coverage", () => {
    expect(step7()).toContain("measured across all layers");
    expect(step7()).toContain("publish all-layer coverage");
    expect(step7()).toContain("`shipwright-coverage` artifact contains every layer");
  });

  it("says runner exclusions never narrow what the artifact measures", () => {
    expect(step7()).toContain("never narrow what the artifact measures");
  });

  it("cites coverage-output.md rather than restating it", () => {
    expect(step7()).toContain("references/coverage-output.md");
  });
});

describe("SKILL.md — Step 7 rising coverage minimum", () => {
  const step7 = () =>
    content.slice(content.indexOf("### Step 7"), content.indexOf("### Step 8"));

  it("sets the line floor at 90%, not 80%", () => {
    expect(step7()).toContain("≥90% line");
    expect(step7()).not.toMatch(/≥80% line/);
  });

  it("describes a rising minimum checked inside CI on complete results", () => {
    expect(step7()).toContain("rising minimum, checked inside `CI`");
    expect(step7()).toContain("`coverage-check` job");
    expect(step7()).toContain("Never compare partial coverage");
    expect(step7()).toContain("missing or failed report fails the check");
  });
});

describe("test-system.md.tmpl — line target", () => {
  it("uses the 90% line target", () => {
    const tmpl = readFileSync(
      join(import.meta.dir, "..", "..", "assets", "templates", "test-system.md.tmpl"),
      "utf8",
    );
    expect(tmpl).toContain("≥90% line");
    expect(tmpl).not.toContain("≥80% line");
  });
});

describe("test-system.md.tmpl — branch protection", () => {
  const tmpl = readFileSync(
    join(import.meta.dir, "..", "..", "assets", "templates", "test-system.md.tmpl"),
    "utf8",
  );
  it("requires the single CI check", () => {
    expect(tmpl).toContain("the single `CI` check");
  });
  it("does not ask for conversation resolution", () => {
    expect(tmpl).not.toContain("Require conversation resolution");
  });
});
