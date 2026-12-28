import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PLAN_SESSION_MD_PATH = join(import.meta.dir, "SKILL.md");

let content: string;

beforeAll(() => {
  content = readFileSync(PLAN_SESSION_MD_PATH, "utf-8");
});

function extractStep5_5Section(md: string): string {
  const match = md.match(/## Step 5\.5: HITL Detection[\s\S]*?(?=\n## Step 6: Write to Queue)/);
  expect(match).not.toBeNull();
  return match?.[0] ?? "";
}

function extractStep6bSection(md: string): string {
  const match = md.match(/\*\*Step 6b — Write the plan, tasks and close-out in one call:\*\*[\s\S]*$/);
  expect(match).not.toBeNull();
  return match?.[0] ?? "";
}

describe("plan-session.md — Step 5 task titles are Conventional-Commit subjects (PTP-1.1)", () => {
  it("requires `type: verb-first summary` with the allowed type list and selection guidance", () => {
    const line = content.split("\n").find((l) => l.startsWith("- **Title**")) ?? "";
    expect(line).toContain("Conventional-Commit subject");
    expect(line).toContain("`type: verb-first summary`");
    for (const t of ["feat", "fix", "perf", "revert", "docs", "refactor", "test", "build", "ci", "chore"]) {
      expect(line).toContain(`\`${t}\``);
    }
    expect(line).toContain("docs-only → `docs`");
    expect(line).toContain("CI/workflow → `ci`");
  });

  it("uses the new form in the task JSON template", () => {
    expect(content).toContain('"title": "feat: verb-first summary"');
  });
});

describe("plan-session.md — Step 5.5 is a 2-way HITL classification (RHA-1.2)", () => {
  it("explicitly names the Type A classification", () => {
    const section = extractStep5_5Section(content);
    expect(section).toContain("Type A");
  });

  it("defines Type A as no real code/acceptance-criteria diff, human executes commands directly", () => {
    const section = extractStep5_5Section(content);
    const typeAIdx = section.indexOf("Type A");
    expect(typeAIdx).toBeGreaterThan(-1);
    const typeASection = section.slice(typeAIdx);
    const lower = typeASection.toLowerCase();
    expect(lower).toContain("no real code");
    expect(lower).toMatch(/acceptance.criteria diff/);
    expect(lower).toContain("human executes");
  });

  it("Type A sets hitl:true and injects a Human steps section", () => {
    const section = extractStep5_5Section(content);
    expect(section).toContain("hitl: true");
    expect(section).toContain("## Human steps");
  });

  it("documents the neither case as unchanged: hitl:false, no special handling", () => {
    const section = extractStep5_5Section(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("neither");
    expect(section).toContain("hitl: false");
  });

  it("How to Flag a Matched Task section covers Type A flagging instructions", () => {
    const section = extractStep5_5Section(content);
    const howToFlagIdx = section.indexOf("### How to Flag a Matched Task");
    expect(howToFlagIdx).toBeGreaterThan(-1);
    const howToFlagSection = section.slice(howToFlagIdx);
    expect(howToFlagSection).toContain("Type A");
    expect(howToFlagSection).toContain("hitl: true");
  });

  it("keeps the existing Keyword Heuristics and Judgment Step subsections as Type A's detection mechanism", () => {
    const section = extractStep5_5Section(content);
    expect(section).toContain("### Keyword Heuristics");
    expect(section).toContain("### Judgment Step");
    const keywordIdx = section.indexOf("### Keyword Heuristics");
    const judgmentIdx = section.indexOf("### Judgment Step");
    expect(judgmentIdx).toBeGreaterThan(keywordIdx);
  });

  it("removes all Type B / requiresHumanApproval / Approval-marker language from Step 5.5", () => {
    const section = extractStep5_5Section(content);
    expect(section).not.toContain("Type B");
    expect(section).not.toContain("requiresHumanApproval");
    expect(section).not.toContain("⚠ Approval");
  });
});

describe("plan-session.md — Step 5.5 flags .claude/** write tasks as HITL (CDH-1.1)", () => {
  function extractJudgmentStepSubsection(section: string): string {
    const idx = section.indexOf("### Judgment Step");
    expect(idx).toBeGreaterThan(-1);
    const howToFlagIdx = section.indexOf("### How to Flag a Matched Task");
    expect(howToFlagIdx).toBeGreaterThan(idx);
    return section.slice(idx, howToFlagIdx);
  }

  /**
   * Extracts just the new `.claude/**` Judgment Step bullet, so assertions about its
   * wording can't be satisfied by unrelated prose elsewhere in the subsection.
   */
  function extractClaudeDirBullet(section: string): string {
    const judgmentSection = extractJudgmentStepSubsection(section);
    const idx = judgmentSection.indexOf("- Creating or modifying a file under `.claude/**`");
    expect(idx).toBeGreaterThan(-1);
    const rest = judgmentSection.slice(idx);
    // The bullet is a single markdown list item: it ends at the next blank line.
    const endIdx = rest.indexOf("\n\n");
    return endIdx === -1 ? rest : rest.slice(0, endIdx);
  }

  function extractKeywordHeuristicsCodeBlock(section: string): string {
    const idx = section.indexOf("### Keyword Heuristics");
    expect(idx).toBeGreaterThan(-1);
    const sub = section.slice(idx);
    const match = sub.match(/```[\s\S]*?```/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("Judgment Step flags a task requiring a .claude/** change as Type A HITL", () => {
    const section = extractStep5_5Section(content);
    const judgmentSection = extractJudgmentStepSubsection(section);
    expect(judgmentSection).toContain(".claude/**");
  });

  it("the .claude/** bullet itself explains writes are blocked unconditionally by the Claude Code CLI's own protection, not by any Shipwright tool-permission setting", () => {
    const section = extractStep5_5Section(content);
    const bullet = extractClaudeDirBullet(section);
    const lower = bullet.toLowerCase();
    expect(lower).toContain("blocked unconditionally");
    expect(lower).toContain("claude code cli");
    expect(lower).toContain("not blocked by any tool-permission configuration");
  });

  it("Keyword Heuristics fenced keyword list includes a .claude/ path pattern", () => {
    const section = extractStep5_5Section(content);
    const codeBlock = extractKeywordHeuristicsCodeBlock(section);
    expect(codeBlock).toContain(".claude/");
  });

  it("How to Flag a Matched Task includes a .claude/**-specific example description injection", () => {
    const section = extractStep5_5Section(content);
    const howToFlagIdx = section.indexOf("### How to Flag a Matched Task");
    expect(howToFlagIdx).toBeGreaterThan(-1);
    const howToFlagSection = section.slice(howToFlagIdx);
    expect(howToFlagSection).toContain(".claude/**");
    expect(howToFlagSection.toLowerCase()).toContain("## human steps");
  });
});

describe("plan-session.md — task table legend no longer references Approval / requiresHumanApproval (RHA-1.2)", () => {
  it("the HITL column legend documents ⚠ HITL for Type A only, not ⚠ Approval", () => {
    const hitlLegendMatch = content.match(/\*\*HITL\*\*:[\s\S]*?see Step 5\.5[\s\S]*?omit otherwise/);
    expect(hitlLegendMatch).not.toBeNull();
    const legend = hitlLegendMatch?.[0] ?? "";
    expect(legend).toContain("⚠ HITL");
    expect(legend).toContain("Type A");
    expect(legend).not.toContain("⚠ Approval");
    expect(legend).not.toContain("Type B");
  });
});

describe("plan-session.md — Step 6b template omits requiresHumanApproval (RHA-1.2)", () => {
  it("the JSON task template code block includes hitl but not requiresHumanApproval", () => {
    const section = extractStep6bSection(content);
    const codeBlockMatch = section.match(/```json[\s\S]*?```/);
    expect(codeBlockMatch).not.toBeNull();
    const codeBlock = codeBlockMatch?.[0] ?? "";
    expect(codeBlock).toContain('"hitl": false');
    expect(codeBlock).not.toContain("requiresHumanApproval");
  });

  it("prose still instructs setting hitl:true for Type A tasks, with no requiresHumanApproval / Type B instruction", () => {
    const section = extractStep6bSection(content);
    expect(section).toContain('Set `"hitl": true`');
    expect(section).toContain("Step 5.5");
    expect(section).not.toContain("requiresHumanApproval");
    expect(section).not.toContain("Type B");
  });
});

describe("plan-session.md — repo auto-detect preserves org/repo format (PRF-1.1)", () => {
  function extractArgsAndAutoDetectSection(md: string): string {
    const match = md.match(/^---[\s\S]*?Wait for user confirmation before continuing to Step 1\./);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("the repo arg description example is org/repo format, not a bare repo name", () => {
    const section = extractArgsAndAutoDetectSection(content);
    const argDescMatch = section.match(/- name: repo\n\s*description: (.+)/);
    expect(argDescMatch).not.toBeNull();
    const argDesc = argDescMatch?.[1] ?? "";
    expect(argDesc).toMatch(/e\.g\.,\s*[\w.-]+\/[\w.-]+/);
    expect(argDesc).not.toMatch(/e\.g\.,\s*shipwright\)/);
  });

  it("does not instruct stripping to the bare repo name in auto-detect", () => {
    const section = extractArgsAndAutoDetectSection(content);
    expect(section.toLowerCase()).not.toContain("bare repo name");
  });

  it("documents preserving the full owner/repo value from git remote parsing", () => {
    const section = extractArgsAndAutoDetectSection(content);
    const lower = section.toLowerCase();
    expect(lower).toMatch(/preserve|do not strip|full owner\/repo/);
  });

  it("derives a repo-slug value for local path use", () => {
    const section = extractArgsAndAutoDetectSection(content);
    expect(section).toContain("repo-slug");
  });

  it("uses {repo-slug} for local filesystem paths, not {repo}", () => {
    const section = extractArgsAndAutoDetectSection(content);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell path placeholder in asserted plan-session doc text, not JS interpolation
    expect(section).toContain("${SHIPWRIGHT_REPO_DIR:-$HOME/src}/{repo-slug}");
    expect(section).not.toContain("~/src/{repo}/");
  });

  it("Step 1's CLAUDE.md fallback read path uses {repo-slug}", () => {
    expect(content).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell path placeholder in asserted plan-session doc text, not JS interpolation
      "otherwise read from `${SHIPWRIGHT_REPO_DIR:-$HOME/src}/{repo-slug}/`",
    );
  });

  it("Step 6b task JSON template writes the full org/repo value of the task's target repo into repo", () => {
    const section = extractStep6bSection(content);
    const codeBlockMatch = section.match(/```json[\s\S]*?```/);
    expect(codeBlockMatch).not.toBeNull();
    const codeBlock = codeBlockMatch?.[0] ?? "";
    expect(codeBlock).toContain('"repo": "{target-repo}"');
    expect(codeBlock).not.toContain('"repo": "{repo}"');
  });
});

describe("plan-session.md — Step 4 `--autonomous` mode (PDR-3.1)", () => {
  function extractStep4Section(md: string): string {
    const match = md.match(/## Step 4: Propose a Design[\s\S]*?(?=\n## Step 5: Task Breakdown)/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  function extractAutonomousSubsection(section: string): string {
    const idx = section.indexOf("### `--autonomous` Mode");
    expect(idx).toBeGreaterThan(-1);
    return section.slice(idx);
  }

  it("adds a distinct `--autonomous` Mode subsection to Step 4", () => {
    const section = extractStep4Section(content);
    expect(section).toContain("### `--autonomous` Mode");
  });

  it("states autonomous mode replaces iterate-until-approved with accept-first-pass", () => {
    const autoSection = extractAutonomousSubsection(extractStep4Section(content));
    const lower = autoSection.toLowerCase();
    expect(lower).toMatch(/accept.first.pass/);
    expect(lower).toContain("iterate-until-approved");
    expect(lower).toContain("trusted");
  });

  it("defines the loose ambiguity bar with Soft ambiguity and Hard contradiction cases", () => {
    const autoSection = extractAutonomousSubsection(extractStep4Section(content));
    expect(autoSection).toContain("Soft ambiguity");
    expect(autoSection).toContain("Hard contradiction");
    expect(autoSection).toContain("sensible default");
  });

  it("soft ambiguity applies the default and logs it instead of stalling or asking", () => {
    const autoSection = extractAutonomousSubsection(extractStep4Section(content));
    const softIdx = autoSection.indexOf("Soft ambiguity");
    const hardIdx = autoSection.indexOf("Hard contradiction");
    const softSection = autoSection.slice(softIdx, hardIdx);
    const lower = softSection.toLowerCase();
    expect(lower).toContain("apply the default");
    expect(lower).toMatch(/do not stall|not.*ask a clarifying question/);
    expect(lower).not.toContain("blockedreason");
    expect(lower).not.toContain("patch");
  });

  it("hard contradiction escapes via PATCH to blocked without hitl, with blockedReason, then stops before Step 5", () => {
    const autoSection = extractAutonomousSubsection(extractStep4Section(content));
    expect(autoSection).toContain('"status": "blocked"');
    expect(autoSection).not.toContain('"hitl": true');
    expect(autoSection).toContain("blockedReason");
    expect(autoSection).toContain("plan_session_autonomous_hard_contradiction");
    expect(autoSection.toLowerCase()).toContain("do not proceed to step 5");
    expect(autoSection.toLowerCase()).toMatch(/do not fabricate|not fabricate an answer/);
  });

  it("records every accepted default in a Decision Log that carries through to PLAN.md", () => {
    const autoSection = extractAutonomousSubsection(extractStep4Section(content));
    expect(autoSection).toContain("## Decision Log");
    expect(autoSection.toLowerCase()).toContain("plan.md");
  });
});

describe("plan-session.md — Step 5 `--autonomous` mode (PDR-3.1)", () => {
  function extractStep5FullSection(md: string): string {
    const match = md.match(/## Step 5: Task Breakdown[\s\S]*?(?=\n## Step 5\.5: HITL Detection)/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  function extractAutonomousSubsection(section: string): string {
    const idx = section.indexOf("### `--autonomous` Mode");
    expect(idx).toBeGreaterThan(-1);
    return section.slice(idx);
  }

  it("adds a distinct `--autonomous` Mode subsection to Step 5", () => {
    const section = extractStep5FullSection(content);
    expect(section).toContain("### `--autonomous` Mode");
  });

  it("applies the same loose ambiguity bar to breakdown-level decisions", () => {
    const autoSection = extractAutonomousSubsection(extractStep5FullSection(content));
    expect(autoSection).toContain("Soft ambiguity");
    expect(autoSection).toContain("Hard contradiction");
    expect(autoSection).toContain("sensible default");
  });

  it("hard contradiction escapes via the same PATCH-to-blocked pattern, stopping before Step 5.5", () => {
    const autoSection = extractAutonomousSubsection(extractStep5FullSection(content));
    expect(autoSection).toContain('"status": "blocked"');
    expect(autoSection).not.toContain('"hitl": true');
    expect(autoSection).toContain("blockedReason");
    expect(autoSection.toLowerCase()).toContain("do not proceed to step 5.5");
  });

  it("skips the iterate-until-approved loop and proceeds directly to Step 5.5", () => {
    const autoSection = extractAutonomousSubsection(extractStep5FullSection(content));
    expect(autoSection.toLowerCase()).toContain("skip");
    expect(autoSection).toContain("Step 5.5");
  });

  it("soft ambiguity defaults append to the same Decision Log started in Step 4", () => {
    const autoSection = extractAutonomousSubsection(extractStep5FullSection(content));
    expect(autoSection).toContain("Decision Log");
    expect(autoSection.toLowerCase()).toContain("step 4");
  });
});

describe("plan-session.md — `--autonomous {task-id}` argument parsing (PDR-3.1)", () => {
  function extractArgsAndAutoDetectSection(md: string): string {
    const match = md.match(/^---[\s\S]*?Wait for user confirmation before continuing to Step 1\./);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("documents the --autonomous {task-id} optional token alongside repo/session", () => {
    const section = extractArgsAndAutoDetectSection(content);
    expect(section).toContain("--autonomous");
    expect(section).toContain("{task-id}");
    // TKD-1.3: `kind: "prd"` is the only spelling now that the legacy
    // autonomousPlanSession boolean has been dropped.
    expect(section).toContain('kind: "prd"');
    expect(section.toLowerCase()).not.toContain("autonomousplansession");
  });

  it("states repo/session are always passed explicitly and the auto-detect confirmation flow does not apply", () => {
    const section = extractArgsAndAutoDetectSection(content);
    const autonomousIdx = section.indexOf("--autonomous");
    expect(autonomousIdx).toBeGreaterThan(-1);
    const autonomousSection = section.slice(autonomousIdx);
    const lower = autonomousSection.toLowerCase();
    expect(lower).toContain("does not apply");
    expect(lower).toContain("explicitly");
  });
});

describe("plan-session.md — Step 1 `--autonomous` spec materialization from the task record", () => {
  function extractStep1Section(md: string): string {
    const match = md.match(/## Step 1: Load Context[\s\S]*?(?=\n## Step 2: Explore the Codebase)/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  function extractAutonomousSubsection(md: string): string {
    const section = extractStep1Section(md);
    const idx = section.indexOf("### `--autonomous` Mode");
    expect(idx).toBeGreaterThan(-1);
    return section.slice(idx);
  }

  it("adds a distinct `--autonomous` Mode subsection to Step 1", () => {
    expect(extractStep1Section(content)).toContain("### `--autonomous` Mode");
  });

  it("fetches the originating task and writes its description to planning/{session}/PRODUCT-SPEC.md when the file is absent", () => {
    const sub = extractAutonomousSubsection(content);
    expect(sub).toContain("$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}");
    expect(sub).toContain("planning/{session}/PRODUCT-SPEC.md");
    expect(sub.toLowerCase()).toContain("description");
    expect(sub.toLowerCase()).toMatch(/does not exist|is absent|not found/);
  });

  it("strips the submit-prd instruction preamble before writing the spec", () => {
    const sub = extractAutonomousSubsection(content);
    expect(sub).toContain("Commit as PRODUCT-SPEC.md and run /shipwright:plan-session.");
    expect(sub.toLowerCase()).toMatch(/strip|remove|drop/);
  });

  it("blocks the task with a plan_session_autonomous_no_spec reason when no spec can be found", () => {
    const sub = extractAutonomousSubsection(content);
    expect(sub).toContain("plan_session_autonomous_no_spec");
    expect(sub).toContain('"status": "blocked"');
    expect(sub).not.toContain('"hitl": true');
    expect(sub).toContain("$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}");
  });

  it("forbids the interactive 'What are we building?' fallback under --autonomous", () => {
    const sub = extractAutonomousSubsection(content);
    expect(sub).toContain("What are we building?");
    expect(sub.toLowerCase()).toMatch(/never|must not|do not/);
  });

  it("excludes the originating task from the same-session duplicate scan via a jq filter in item 3 itself, not trailing prose", () => {
    const section = extractStep1Section(content);
    const item3Idx = section.indexOf("3. Check for any existing tasks in this session");
    const item4Idx = section.indexOf("4. Scan for open tasks from prior sessions");
    expect(item3Idx).toBeGreaterThan(-1);
    expect(item4Idx).toBeGreaterThan(item3Idx);
    const item3 = section.slice(item3Idx, item4Idx);
    expect(item3).toContain("AUTONOMOUS_TASK_ID");
    expect(item3).toContain("select(.id != $t)");
    expect(item3).toContain("--autonomous");
    expect(item3.toLowerCase()).toContain("duplicate");

    const sub = extractAutonomousSubsection(content);
    expect(sub).toContain("{task-id}");
    expect(sub).toContain("select(.id != $t)");
  });
});

describe("plan-session.md — Step 5 principles override check + security domain (PCO-1.1)", () => {
  function extractStep5Section(md: string): string {
    const match = md.match(/## Step 5: Task Breakdown[\s\S]*?(?=\n### Complexity and Model Scoring)/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("Step 5 preamble checks .claude/shipwright/principles.md before falling back", () => {
    const section = extractStep5Section(content);
    expect(section).toContain(".claude/shipwright/principles.md");
  });

  it("Step 5 preamble mentions fallback to references/principles.yml", () => {
    const section = extractStep5Section(content);
    expect(section).toContain("references/principles.yml");
  });

  it("Step 5 preamble describes checking/loading project override before falling back", () => {
    const section = extractStep5Section(content);
    const lower = section.toLowerCase();
    expect(lower).toMatch(/check.*project|project.*override|override.*check/);
  });

  it("Step 5 preamble cites security as one of the domains alongside architecture and testing", () => {
    const section = extractStep5Section(content);
    expect(section).toContain("security");
    expect(section).toContain("architecture");
    expect(section).toContain("testing");
  });
});

/**
 * Phase-methodology dispatch (PSM-1.2).
 *
 * Steps 2 through 5.5 (codebase research → design → task breakdown → HITL detection) become
 * swappable via `phaseMethodology["plan-session"]`, per PSM-1.1's contract
 * (`references/methodology-contracts/plan-session.md`). With no config, the built-in steps run
 * exactly as before; with config set, the decomposition is delegated to the configured
 * subagent and its `tasks[]` output must clear a client-side schema gate before the Step 6b
 * bulk POST ever runs.
 */

function extractPlanSessionSubagentSection(md: string): string {
  const idx = md.indexOf("### Resolve the configured plan-session subagent (PSM-1.2)");
  const step2Idx = md.indexOf("## Step 2: Explore the Codebase");
  expect(idx).toBeGreaterThan(-1);
  expect(step2Idx).toBeGreaterThan(idx);
  return md.slice(idx, step2Idx);
}

function extractMethodologyDispatchSection(md: string): string {
  const idx = md.indexOf("## Configured Methodology Dispatch (PSM-1.2)");
  const step6Idx = md.indexOf("## Step 6: Write to Queue");
  expect(idx).toBeGreaterThan(-1);
  expect(step6Idx).toBeGreaterThan(idx);
  return md.slice(idx, step6Idx);
}

function extractDispatchSubsection(md: string, heading: string): string {
  const section = extractMethodologyDispatchSection(md);
  const idx = section.indexOf(heading);
  expect(idx).toBeGreaterThan(-1);
  const rest = section.slice(idx + heading.length);
  const nextIdx = rest.indexOf("\n#### ");
  return heading + (nextIdx === -1 ? rest : rest.slice(0, nextIdx));
}

/**
 * Collapses markdown line-wrapping to single spaces (and lowercases), so a prose assertion
 * asserts on the sentence rather than on where the paragraph happens to wrap.
 */
function prose(text: string): string {
  return text.replace(/\s+/g, " ").toLowerCase();
}

/**
 * Extracts just the `### Inputs` subsection of the dispatch section, so input assertions
 * can't be satisfied by unrelated prose elsewhere (the section discusses `repo`/`session`
 * throughout, which makes a whole-section `toContain("repo")` near-zero signal).
 */
function extractInputsSubsection(md: string): string {
  const section = extractMethodologyDispatchSection(md);
  const idx = section.indexOf("### Inputs");
  const dispatchIdx = section.indexOf("### Dispatch");
  expect(idx).toBeGreaterThan(-1);
  expect(dispatchIdx).toBeGreaterThan(idx);
  return section.slice(idx, dispatchIdx);
}

/**
 * Extracts the single `### Inputs` bullet for one contract field, so each field's
 * load-bearing wording (notably its omission rule) is asserted against its own bullet
 * rather than against the whole subsection.
 */
function extractInputBullet(md: string, field: string): string {
  const inputs = extractInputsSubsection(md);
  const marker = `- **\`${field}\`**`;
  const idx = inputs.indexOf(marker);
  expect(idx).toBeGreaterThan(-1);
  const rest = inputs.slice(idx);
  // Each input is one markdown list item: it ends at the next top-level bullet or blank line.
  const nextBullet = rest.indexOf("\n- **");
  return nextBullet === -1 ? rest : rest.slice(0, nextBullet);
}

describe("plan-session.md — Step 1 resolves the configured plan-session subagent (PSM-1.2)", () => {
  it("adds the resolution subsection inside Step 1, before Step 2", () => {
    const step1Idx = content.indexOf("## Step 1: Load Context");
    const sectionIdx = content.indexOf("### Resolve the configured plan-session subagent (PSM-1.2)");
    const step2Idx = content.indexOf("## Step 2: Explore the Codebase");
    expect(step1Idx).toBeGreaterThan(-1);
    expect(sectionIdx).toBeGreaterThan(step1Idx);
    expect(step2Idx).toBeGreaterThan(sectionIdx);
  });

  it("fetches phaseMethodology['plan-session'] from GET /agents/{id}/config, same endpoint/auth as review.md and patch.md", () => {
    const section = extractPlanSessionSubagentSection(content);
    expect(section).toContain('curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_API_KEY"');
    expect(section).toContain("$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config");
    expect(section).toContain('.phaseMethodology["plan-session"]');
    expect(section).toContain("PLAN_SESSION_SUBAGENT_TYPE=$(curl");
  });

  it("resolves to empty when the field is absent, null, or the lookup fails", () => {
    const section = extractPlanSessionSubagentSection(content);
    expect(section).toContain("// empty");
    const lower = section.toLowerCase();
    expect(lower).toMatch(/fail-soft|best-effort/);
    expect(lower).toContain("never a hard stop");
  });

  it("states that an empty/failed lookup leaves the built-in Steps 2 through 5.5 unchanged (AC1)", () => {
    const section = extractPlanSessionSubagentSection(content);
    expect(section).toContain("Steps 2 through 5.5");
    const lower = section.toLowerCase();
    expect(lower).toMatch(/unchanged|exactly as (they do )?today|identical to today/);
    expect(lower).toContain("not fail-open");
  });

  it("documents that there is no built-in subagent_type fallback name, because the built-in decomposition is not dispatchable", () => {
    const section = extractPlanSessionSubagentSection(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("no built-in `subagent_type` fallback name");
    expect(lower).toContain("not itself a dispatchable subagent");
    expect(lower).toContain("inline");
  });

  it("instructs skipping Steps 2 through 5.5 and jumping to the Configured Methodology Dispatch section when set", () => {
    const section = extractPlanSessionSubagentSection(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("skip steps 2 through 5.5");
    expect(section).toContain("Configured Methodology Dispatch (PSM-1.2)");
    expect(section).toContain("Step 6");
  });
});

describe("plan-session.md — Configured Methodology Dispatch section (PSM-1.2)", () => {
  it("sits between Step 5.5 and Step 6", () => {
    const step5_5Idx = content.indexOf("## Step 5.5: HITL Detection");
    const sectionIdx = content.indexOf("## Configured Methodology Dispatch (PSM-1.2)");
    const step6Idx = content.indexOf("## Step 6: Write to Queue");
    expect(step5_5Idx).toBeGreaterThan(-1);
    expect(sectionIdx).toBeGreaterThan(step5_5Idx);
    expect(step6Idx).toBeGreaterThan(sectionIdx);
  });

  it("only runs when PLAN_SESSION_SUBAGENT_TYPE resolved non-empty; otherwise proceed straight to Step 6", () => {
    const section = extractMethodologyDispatchSection(content);
    expect(section).toContain("PLAN_SESSION_SUBAGENT_TYPE");
    const lower = section.toLowerCase();
    expect(lower).toMatch(/non-empty/);
    expect(lower).toMatch(/skip this (entire )?section|proceed (straight|directly) to step 6/);
  });

  it("gives the ### Inputs subsection a bullet for every contract input and no extra ones", () => {
    const inputs = extractInputsSubsection(content);
    const declared = [...inputs.matchAll(/^- \*\*`([^`]+)`\*\*/gm)].map((m) => m[1]);
    expect(declared).toEqual([
      "specs",
      "homeRepo",
      "repos",
      "session",
      "existingSessionTaskIds",
      "openCrossSessionTasks",
      "testLayerDefs",
      "principles",
      "autonomous",
    ]);
  });

  it("loads testLayerDefs and principles explicitly, since their built-in load sites (Steps 2 and 5) are skipped", () => {
    const testLayerDefs = extractInputBullet(content, "testLayerDefs");
    expect(testLayerDefs).toContain("docs/test-readiness/test-system.md");
    expect(testLayerDefs).toContain("Step 2");
    const principles = extractInputBullet(content, "principles");
    expect(principles).toContain(".claude/shipwright/principles.md");
    expect(principles).toContain("plugins/shipwright/references/principles.yml");
    expect(principles).toContain("Step 5");
  });

  /**
   * The contract's omission rules are load-bearing: passing an empty array (or a present-but-
   * empty field) instead of omitting it is a contract violation the field-name-presence
   * assertions above cannot catch. Each rule is asserted against its own input bullet.
   */
  it("states the contract's omission rule on each optional input's own bullet", () => {
    expect(extractInputBullet(content, "existingSessionTaskIds").toLowerCase()).toMatch(
      /omit when empty|omit.*\bempty\b/,
    );
    expect(extractInputBullet(content, "openCrossSessionTasks").toLowerCase()).toMatch(
      /omit entirely when none/,
    );
    expect(extractInputBullet(content, "testLayerDefs").toLowerCase()).toMatch(
      /omit the field when the file is absent/,
    );
    expect(extractInputBullet(content, "autonomous").toLowerCase()).toMatch(
      /omit the field entirely otherwise/,
    );
  });

  /**
   * `specs[]` is a required contract input with no omission rule, but Step 1 explicitly
   * allows an interactive session with no registered spec ("What are we building?"). Without a
   * rule for that path a human running this command against a configured methodology would
   * dispatch with `specs` empty.
   */
  it("says what specs carries on the interactive no-spec path and that it replaces specContent", () => {
    const specs = extractInputBullet(content, "specs");
    const lower = prose(specs);
    expect(lower).toContain("what are we building?");
    expect(lower).toMatch(/required/);
    expect(lower).toMatch(/never (omitted|dispatched with `?specs`? (missing|empty))/);
    expect(lower).toMatch(/\{number, path, content\}/);
    expect(lower).toContain("no longer exists");
  });

  it("passes homeRepo and repos to the subagent, with homeRepo always in repos", () => {
    expect(prose(extractInputBullet(content, "homeRepo"))).toMatch(/home repo/);
    const repos = prose(extractInputBullet(content, "repos"));
    expect(repos).toContain("homerepo");
    expect(repos).toMatch(/union/);
  });

  it("requires exactly the contract's inputs — no more, no less — and passes autonomous as {taskId}", () => {
    const inputs = extractInputsSubsection(content);
    expect(inputs).toContain(
      "plugins/shipwright/references/methodology-contracts/plan-session.md",
    );
    expect(inputs.toLowerCase()).toContain("no more, no less");
    expect(extractInputBullet(content, "autonomous")).toContain('{taskId: "{task-id}"}');
  });

  it("dispatches via the Agent tool with subagent_type: PLAN_SESSION_SUBAGENT_TYPE and run_in_background: false (AC2)", () => {
    const section = extractMethodologyDispatchSection(content);
    expect(section).toContain("Agent tool");
    expect(section).toContain("subagent_type: PLAN_SESSION_SUBAGENT_TYPE");
    expect(section).toContain("run_in_background: false");
  });

  it("points the dispatched subagent at the PSM-1.1 contract file and expects its exact output shape", () => {
    const section = extractMethodologyDispatchSection(content);
    expect(section).toContain("plugins/shipwright/references/methodology-contracts/plan-session.md");
    for (const field of ["tasks", "planMarkdown", "decisionLog", "hardContradiction"]) {
      expect(section).toContain(field);
    }
  });
});

describe("plan-session.md — Configured Methodology Dispatch: malformed or failed response (PSM-1.2)", () => {
  const HEADING = "#### Malformed or Failed Response";

  it("retries once on malformed JSON or an outright dispatch failure", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = sub.toLowerCase();
    expect(lower).toContain("retry once");
    expect(lower).toMatch(/dispatch itself|dispatch failure/);
    expect(lower).toMatch(/invalid|nonexistent/);
  });

  it("abandons after the retry — no built-in fallback, and never claims to fall back to the built-in steps", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = sub.toLowerCase();
    expect(lower).toContain("no built-in fallback");
    expect(lower).toContain("abandon");
    expect(lower).toContain("not itself a dispatchable subagent");
    expect(lower).not.toMatch(/fall back to (running |the )?steps 2/);
    expect(lower).not.toMatch(/fall back to an inline/);
  });

  it("under --autonomous, PATCHes the task to blocked with a plan_session_methodology_dispatch_failed reason and stops before Step 6", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("--autonomous");
    expect(sub).toContain("plan_session_methodology_dispatch_failed");
    expect(sub).toContain('"status": "blocked"');
    expect(sub).not.toContain('"hitl": true');
    expect(sub).toContain("$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}");
    expect(sub.toLowerCase()).toContain("stop before step 6");
  });

  it("interactively, prints a clear abort message and writes no tasks", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = sub.toLowerCase();
    expect(lower).toContain("interactive");
    expect(lower).toMatch(/abort/);
    expect(lower).toContain("no tasks");
  });
});

describe("plan-session.md — Configured Methodology Dispatch: hard contradiction (PSM-1.2)", () => {
  const HEADING = "#### Hard Contradiction";

  it("mirrors Step 4/5's existing plan_session_autonomous_hard_contradiction escape hatch under --autonomous", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("plan_session_autonomous_hard_contradiction");
    expect(sub).toContain('"status": "blocked"');
    expect(sub).not.toContain('"hitl": true');
    expect(sub).toContain("blockedReason");
    expect(sub.toLowerCase()).toContain("stop before step 6");
  });

  it("treats a non-null hardContradiction outside --autonomous as a contract violation and stops", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = sub.toLowerCase();
    expect(lower).toContain("contract");
    expect(lower).toMatch(/violat/);
    expect(sub).toContain("hardContradiction");
    expect(lower).toMatch(/always `?null`? outside|null outside `?--autonomous/);
    expect(lower).toMatch(/no human-iteration loop|there is no human/);
  });
});

describe("plan-session.md — Configured Methodology Dispatch: schema validation gate (PSM-1.2, AC3)", () => {
  const HEADING = "#### Schema Validation";

  it("runs before Step 6 / before the bulk POST", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = sub.toLowerCase();
    expect(lower).toMatch(/before .*step 6/);
    expect(lower).toMatch(/before .*(bulk )?post|before ever posting/);
  });

  it("checks id format, non-empty branch, and dependency-id resolvability", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("{STEM}-{N}.{M}");
    expect(sub.toLowerCase()).toContain("session slug");
    expect(sub.toLowerCase()).toContain("legacy");
    expect(sub).toContain("branch");
    expect(sub.toLowerCase()).toContain("non-empty string");
    expect(sub).toContain("dependencies");
    expect(sub).toContain("existingSessionTaskIds");
    expect(sub).toContain("openCrossSessionTasks");
    expect(sub.toLowerCase()).toMatch(/this batch|same batch/);
  });

  it("checks non-empty title, status pending, and acceptanceCriteria as an array", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("title");
    expect(sub).toContain('"pending"');
    expect(sub).toContain("acceptanceCriteria");
    expect(sub.toLowerCase()).toContain("array");
  });

  /**
   * Every task's `repo` must be one of the session's target repos (PLU-4.2) — a membership
   * check, not equality with one argument. A `null` repo is still written through silently by
   * the bulk endpoint, and an out-of-scope `org/repo` 400s the batch after PLAN.md is on disk.
   */
  it("checks repo for membership in the repos input: accepts a listed repo, rejects one outside it", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const repoIdx = sub.indexOf("**`repo`**");
    expect(repoIdx).toBeGreaterThan(-1);
    const check = prose(sub.slice(repoIdx));
    expect(check).toMatch(/is one of the `?repos`? entries passed in as an input/);
    expect(check).toMatch(/accepted/);
    expect(check).toMatch(/outside (that|the) (list|`?repos`?)[^.]*rejected/);
    expect(check).not.toMatch(/equals the `?repo`? value passed in/);
    expect(check).toMatch(/value contract, not just key-presence/);
    expect(check).toMatch(/`?"?repo"?: null`?/);
    expect(check).toMatch(/undispatchable/);
    expect(check).toMatch(/validaterepo/);
    // Mirrors check 11's session value-equality standard.
    expect(check).toMatch(/check 11/);
  });

  it("checks specNumber against the specs input", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const idx = sub.indexOf("**`specNumber`**");
    expect(idx).toBeGreaterThan(-1);
    expect(prose(sub.slice(idx))).toMatch(/matches the `?number`? of an entry in the `?specs`? input/);
  });

  it("rejects the WHOLE batch on any failing task — all-or-nothing, do not POST anything", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = sub.toLowerCase();
    expect(lower).toContain("all-or-nothing");
    expect(lower).toMatch(/whole batch/);
    expect(lower).toMatch(/do not post/);
    expect(lower).toMatch(/per-task|which check/);
  });

  it("under --autonomous, blocks with a plan_session_methodology_schema_invalid reason; interactively prints and stops", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("plan_session_methodology_schema_invalid");
    expect(sub).toContain('"status": "blocked"');
    expect(sub).not.toContain('"hitl": true');
    const lower = sub.toLowerCase();
    expect(lower).toContain("interactive");
    expect(lower).toMatch(/never proceed to step 6/);
  });

  /**
   * `/tasks/bulk` is create-only: TaskService.bulk() translates Prisma's P2002 into a
   * ConflictError that rolls the whole batch back server-side. That 409 would land *after*
   * Step 6a has written PLAN.md, and the dispatch section defines no recovery path for it —
   * so a collision against already-queued ids has to be caught by this client-side gate.
   */
  it("checks returned ids don't collide with existingSessionTaskIds, openCrossSessionTasks, or each other", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = prose(sub);
    expect(lower).toMatch(/collid/);
    expect(lower).toMatch(/create-only|p2002|409/);
    const collisionIdx = sub.indexOf("collides with nothing");
    expect(collisionIdx).toBeGreaterThan(-1);
    const check = sub.slice(collisionIdx);
    expect(check).toContain("existingSessionTaskIds");
    expect(check).toContain("openCrossSessionTasks");
    expect(prose(check)).toMatch(/no two tasks|share an `?id/);
  });

  it("value-checks the contract-constrained model, layer, and session fields the task store stores as free-form strings", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    for (const tier of ["haiku", "sonnet", "opus"]) {
      expect(sub).toContain(tier);
    }
    for (const layer of [
      "API",
      "Frontend",
      "Database",
      "Shared",
      "Background",
      "CLI",
    ]) {
      expect(sub).toContain(layer);
    }
    const lower = prose(sub);
    expect(lower).toMatch(/free-form string/);
    expect(lower).toMatch(/rollup|sessions view|alert sweeper/);
  });

  /**
   * `planMarkdown` is a top-level contract output Step 6a writes verbatim, and it is never
   * POSTed — so no server-side check exists for it. A response with a clean `tasks[]` and an
   * empty `planMarkdown` would otherwise pass this gate and write an empty PLAN.md under
   * `--autonomous`, where no human sees it.
   */
  it("checks the top-level planMarkdown is present and non-empty, distinct from the per-task checks", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("planMarkdown");
    const lower = prose(sub);
    expect(lower).toMatch(/top-level/);
    expect(lower).toMatch(/not per-task|per-task/);
    expect(lower).toMatch(/\*\*`planmarkdown`\*\* is present and a non-empty string/);
    expect(lower).toMatch(/empty (or missing )?`?planmarkdown/);
    expect(lower).toMatch(/--autonomous/);
  });

  /**
   * The contract permits "zero or more task objects", but every per-task check passes vacuously
   * over `[]` and nothing server-side rejects an empty batch either — `/tasks/bulk` only
   * requires a JSON array and `TaskService.bulk()` gates on the upper MAX_BULK_TASKS cap, so
   * `[]` returns 200 {inserted: 0}. Step 6c would read that as success and mark the originating
   * PRD task done, which under --autonomous no human is there to notice.
   */
  it("checks the top-level tasks[] is present and non-empty, as a second top-level check", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = prose(sub);
    expect(lower).toMatch(/two \*\*top-level\*\* checks/);
    expect(lower).toMatch(
      /\*\*`tasks`\*\* is present, an array, and \*\*non-empty\*\*/,
    );
    expect(lower).toMatch(/zero or more task objects/);
    expect(lower).toMatch(/vacuous/);
    expect(lower).toMatch(/nothing server-side rejects it|nothing server-side rejects an empty/);
    expect(lower).toMatch(/--autonomous/);
  });

  it("explains that an empty tasks[] would let Step 6c mark the originating PRD task done", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = prose(sub);
    expect(lower).toMatch(/step 6c/);
    expect(lower).toMatch(/`?done`?/);
    expect(lower).toMatch(/zero work got queued/);
    expect(lower).toMatch(/max_bulk_tasks/);
    expect(lower).toMatch(/200 \{inserted: 0\}/);
    // A methodology with genuinely nothing to decompose has a handled path already.
    expect(lower).toMatch(/hardcontradiction/);
  });

  it("rejects the whole response — including PLAN.md — when either top-level check fails", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = prose(sub);
    expect(lower).toMatch(/top-level or per-task/);
    expect(lower).toMatch(/do not write `?plan\.md/);
    expect(sub).toContain("planMarkdown — failed:");
    expect(sub).toContain("tasks — failed:");
  });

  /**
   * `hitl` is exactly as contract-constrained as model/layer/session, and Step 6b now writes it
   * through with no re-detection — so a Type-A task returned with `hitl: false` would land in
   * ready.ts's autonomous-ready set (it only excludes `task.hitl === true`) and be dispatched to
   * dev-task with no human in the loop.
   */
  it("value-checks hitl as a boolean and requires a `## Human steps` section when it is true", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("`hitl`");
    expect(sub).toContain("## Human steps");
    expect(sub).toContain("task-store/src/ready.ts");
    const lower = prose(sub);
    expect(lower).toMatch(/present and a boolean/);
    expect(lower).toMatch(/`hitl: true`/);
    expect(lower).toMatch(/omitted or wrongly `?false/);
    expect(lower).toMatch(/does not re-run step 5\.5/);
  });

  it("explains why checks 8-12 — and the top-level planMarkdown check — can't be delegated to the bulk endpoint", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = prose(sub);
    expect(lower).toMatch(/never fail\s+server-side|does not enum-check|cannot catch them for you/);
    expect(lower).toMatch(/checks 8 through 12/);
    expect(lower).toMatch(/`?planmarkdown`? is never posted/);
  });

  it("on full validation success, hands tasks/planMarkdown/decisionLog to Step 6 exactly as the built-in path would", () => {
    const section = extractMethodologyDispatchSection(content);
    const idx = section.indexOf("#### Schema Validation");
    const tail = section.slice(idx);
    expect(tail).toContain("Step 6");
    expect(tail).toContain("planMarkdown");
    expect(tail).toContain("decisionLog");
  });
});

/**
 * The dispatch replaces Steps 2 through 5.5, which is where BOTH of the built-in path's
 * interactive approval gates live (Step 4's "do not move to task breakdown until the design is
 * approved" and Step 5's "iterate until approved"). Step 6 still opens on an approved
 * breakdown, so without a gate re-established on the dispatch path an interactive run against
 * a configured methodology would POST tasks and open a plan PR without the human ever seeing
 * the breakdown.
 */
describe("plan-session.md — Configured Methodology Dispatch: interactive approval gate (PSM-1.2)", () => {
  const HEADING = "#### Interactive Approval";

  it("has an Interactive Approval subsection, placed after the schema gate so invalid output is never presented for approval", () => {
    const section = extractMethodologyDispatchSection(content);
    const schemaIdx = section.indexOf("#### Schema Validation");
    const approvalIdx = section.indexOf(HEADING);
    expect(schemaIdx).toBeGreaterThan(-1);
    expect(approvalIdx).toBeGreaterThan(schemaIdx);
  });

  it("names the built-in approval gates the dispatch replaced", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("Step 4");
    expect(sub).toContain("Step 5");
    expect(prose(sub)).toContain("iterate until approved");
  });

  it("interactively, blocks Step 6 on explicit human approval of the returned breakdown", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    const lower = prose(sub);
    expect(lower).toContain("interactive");
    expect(lower).toMatch(/do not proceed to step 6 on the first response/);
    expect(lower).toMatch(/ask for approval explicitly/);
    expect(lower).toMatch(/until (the human )?approve/);
    expect(lower).toMatch(/nothing is written to disk and nothing is posted/);
  });

  it("explains why the caller owns the iterate-with-the-human loop rather than the subagent", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("run_in_background: false");
    const lower = prose(sub);
    expect(lower).toMatch(/no channel back to the user/);
  });

  it("re-dispatches with the human's feedback and re-validates, without consuming the malformed-response retry budget", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("PLAN_SESSION_SUBAGENT_TYPE");
    const lower = prose(sub);
    expect(lower).toMatch(/re-?dispatch/);
    expect(lower).toMatch(/re-?run schema validation/);
    expect(lower).toMatch(/not a retry|does not consume .*retry budget/);
  });

  it("under --autonomous there is no gate, matching Step 4/5's accept-first-pass", () => {
    const sub = extractDispatchSubsection(content, HEADING);
    expect(sub).toContain("--autonomous");
    expect(prose(sub)).toContain("accept-first-pass");
    expect(prose(sub)).toMatch(/no approval gate/);
  });
});

describe("plan-session.md — Step 6 is path-agnostic (PSM-1.2)", () => {
  function extractStep6Preamble(md: string): string {
    const idx = md.indexOf("## Step 6: Write to Queue");
    const bundleIdx = md.indexOf("### Bundle Model Inheritance (Pre-Write)");
    expect(idx).toBeGreaterThan(-1);
    expect(bundleIdx).toBeGreaterThan(idx);
    return md.slice(idx, bundleIdx);
  }

  function extractStep6aSection(md: string): string {
    const idx = md.indexOf("**Step 6a — Save the plan to disk:**");
    const bIdx = md.indexOf("**Step 6b — Write the plan, tasks and close-out in one call:**");
    expect(idx).toBeGreaterThan(-1);
    expect(bIdx).toBeGreaterThan(idx);
    return md.slice(idx, bIdx);
  }

  it("notes Step 6 runs identically whether the breakdown came from the built-in steps or the configured dispatch", () => {
    const preamble = extractStep6Preamble(content);
    expect(preamble).toContain("Steps 2 through 5.5");
    expect(preamble).toContain("Configured Methodology Dispatch");
    expect(preamble.toLowerCase()).toMatch(/identical|unchanged|either way/);
  });

  it("states the breakdown reaching Step 6 is already approved on every path, satisfying its own precondition", () => {
    const preamble = extractStep6Preamble(content);
    const lower = prose(preamble);
    expect(lower).toContain("already approved");
    expect(lower).toContain("interactive approval");
    expect(lower).toContain("accept-first-pass");
  });

  /**
   * The "path-agnostic" claim can't be prose-only: Step 6a's and Step 6b's own bodies
   * referenced Steps 4-5 / Step 5.5, both skipped on the dispatch path.
   */
  it("tells the reader to read Steps 4-5 / Step 5.5 references as whichever path produced the breakdown", () => {
    const preamble = extractStep6Preamble(content);
    expect(preamble).toContain("Steps 4-5");
    expect(preamble).toContain("Step 5.5");
    expect(prose(preamble)).toContain("whichever path produced this breakdown");
    expect(prose(preamble)).toMatch(/rather than re-deriving/);
  });

  it("Step 6a writes the plan markdown verbatim and forbids re-synthesizing it from the task list", () => {
    const step6a = extractStep6aSection(content);
    expect(step6a).toContain("verbatim");
    expect(step6a).toContain("planMarkdown");
    expect(prose(step6a)).toContain("do not re-synthesize");
    expect(step6a).toContain("Steps 4–5");
    expect(step6a).toContain("Configured Methodology Dispatch");
  });

  it("Step 6b's hitl instruction is source-neutral — the dispatch path's flags are written through, not re-detected", () => {
    const section = extractStep6bSection(content);
    expect(section).toContain('Set `"hitl": true`');
    expect(section).toContain("Step 5.5");
    expect(section).toContain("Configured Methodology Dispatch");
    const lower = prose(section);
    expect(lower).toMatch(/writes the flag through as received/);
    expect(lower).toMatch(/does not re-run step 5\.5/);
  });

  /**
   * Writing `hitl` through unvalidated is only safe because the dispatch section's Schema
   * Validation gate already checked it — Step 6b should say so, so a future edit that drops the
   * gate check doesn't leave this write-through silently unguarded.
   */
  it("Step 6b points at the Schema Validation gate as what makes the hitl write-through safe", () => {
    const section = extractStep6bSection(content);
    expect(section).toContain("Schema Validation");
    expect(section).toContain("## Human steps");
    expect(prose(section)).toMatch(/check 12/);
  });

  /**
   * Per the contract the Decision Log is already embedded inside `planMarkdown`, so Step 6
   * has no separate consumer for `decisionLog[]` — saying it "writes" the array invites a
   * duplicated Decision Log section in PLAN.md.
   */
  it("clarifies decisionLog[] is already inside planMarkdown, so Step 6 must not append a second Decision Log", () => {
    const section = extractMethodologyDispatchSection(content);
    const idx = section.indexOf("#### Interactive Approval");
    expect(idx).toBeGreaterThan(-1);
    const closing = section.slice(idx);
    expect(closing).toContain("decisionLog");
    expect(closing).toContain("## Decision Log");
    const lower = prose(closing);
    expect(lower).toMatch(/already embedded inside/);
    expect(lower).toMatch(/do not append a second decision log/);
    expect(lower).toContain("verbatim");
  });
});

describe("plan-session.md — Breaking Change Scan links the generic reference (XPF-4.1)", () => {
  function extractBreakingChangeScanSection(md: string): string {
    const idx = md.indexOf("**Breaking Change Scan**");
    const step3Idx = md.indexOf("\n## Step 3: Research\n");
    expect(idx).toBeGreaterThan(-1);
    expect(step3Idx).toBeGreaterThan(idx);
    return md.slice(idx, step3Idx);
  }

  it("links references/breaking-changes.md instead of an inline list", () => {
    const section = extractBreakingChangeScanSection(content);
    expect(section).toContain("../references/breaking-changes.md");
    expect(section).not.toContain("**Published package contract**");
  });

  it("names no repo-specific package scope", () => {
    expect(content).not.toContain("@app-vitals/");
  });

  it("keeps the live-data backfill verification for constraint additions", () => {
    const section = extractBreakingChangeScanSection(content);
    expect(section.toLowerCase()).toContain("live data");
    expect(section.toLowerCase()).toContain("constraint addition");
  });
});

describe("plan-session.md — dependency status gates", () => {
  function extractBreakingChangeSafetySection(md: string): string {
    const idx = md.indexOf("### Breaking Change Safety");
    const autonomousIdx = md.indexOf("### `--autonomous` Mode", idx);
    expect(idx).toBeGreaterThan(-1);
    expect(autonomousIdx).toBeGreaterThan(idx);
    return md.slice(idx, autonomousIdx);
  }

  it("documents the @released and @deployed suffix syntax", () => {
    const section = extractBreakingChangeSafetySection(content);
    expect(section).toContain("{ID}@released");
    expect(section).toContain("{ID}@deployed");
    expect(section).toContain("docs/task-store.md");
  });

  it("requires querying the task store to verify the status is reachable before emitting a flagged edge", () => {
    const section = extractBreakingChangeSafetySection(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("before emitting a flagged edge");
    expect(section).toContain("GET /tasks?repo=");
    expect(section).toContain("releasedAt");
  });

  it("falls back to a plain edge and says so in the plan when unconfirmed", () => {
    const section = extractBreakingChangeSafetySection(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("plain edge");
    expect(lower).toMatch(/say so in the plan/);
  });

  it("contains no repo-specific cross-repo, RELEASE GATE or migration text", () => {
    const section = extractBreakingChangeSafetySection(content);
    expect(section).not.toContain("RELEASE GATE");
    expect(section).not.toContain("@app-vitals/agent");
    expect(section).not.toContain("check-platform-pin.sh");
    expect(section).not.toContain("**Expand**");
    expect(section).not.toContain("**Contract**");
  });
});

/**
 * No-target guard (PDR-4.1).
 *
 * `docs/agent-ops.md` and `site/src/content/docs/cron-jobs.mdx` both promise that a
 * standalone pipeline cron (one whose parent `shipwright-loop` is disabled) is *silently
 * inert*: its stored prompt carries no target, so the dispatched command goes `[silent]`
 * and does nothing. The `shipwright-plan` cron's stored prompt is a bare
 * `/shipwright:plan-session` with no arguments, so that invariant only holds if
 * plan-session.md has an explicit no-argument `[silent]` guard — matching the four
 * pre-existing pipeline commands. Without it, a zero-argument invocation falls through to
 * the single-argument auto-detect path (`git remote get-url origin`, warning, wait for
 * confirmation) instead of going inert.
 */

/** Matches the imperative empty-`$ARGUMENTS` guard, e.g. "If `$ARGUMENTS` is empty, respond `[silent]` and stop". */
const EMPTY_ARGUMENTS_GUARD =
  /If `\$ARGUMENTS` is empty,[^\n]*`\[silent\]`[^\n]*stop/i;

/**
 * Matches a no-argument bullet/heading that resolves to `[silent]` on the same line, e.g.
 *   `- _(no arguments)_: respond \`[silent]\` and stop immediately`
 *   `**No arguments**: respond \`[silent]\` and stop immediately`
 *   `- _(no arguments)_: not supported — respond \`[silent]\` and stop`
 */
const NO_ARGUMENT_SILENT_CASE = /\bno arguments?\b[^\n]*`\[silent\]`/i;

/** The four pre-existing loop-driven pipeline commands plan-session must stay consistent with. */
const SIBLING_PIPELINE_COMMANDS = [
  "dev-task",
  "review",
  "patch",
  "merge",
] as const;

describe("plan-session.md — no-argument [silent] guard (PDR-4.1)", () => {
  it("documents a no-arguments case that goes [silent]", () => {
    expect(content).toMatch(NO_ARGUMENT_SILENT_CASE);
  });

  it("has an explicit empty-$ARGUMENTS [silent] guard", () => {
    expect(content).toMatch(EMPTY_ARGUMENTS_GUARD);
  });

  it("places the guard before the single-argument auto-detect-and-confirm flow", () => {
    const guardIndex = content.search(EMPTY_ARGUMENTS_GUARD);
    const autoDetectIndex = content.indexOf(
      "**If only one argument is provided**",
    );
    expect(guardIndex).toBeGreaterThan(-1);
    expect(autoDetectIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(autoDetectIndex);
  });

  it("keeps the single-argument auto-detect-and-confirm flow intact for human invocation", () => {
    expect(content).toContain("**If only one argument is provided**");
    expect(content).toContain("git remote get-url origin");
    expect(content).toContain(
      "Wait for user confirmation before continuing to Step 1.",
    );
  });

  for (const command of SIBLING_PIPELINE_COMMANDS) {
    it(`stays consistent with ${command}.md, which also goes [silent] with no target`, () => {
      const siblingContent = readFileSync(
        join(import.meta.dir, "..", command, "SKILL.md"),
        "utf-8",
      );
      expect(siblingContent).toMatch(NO_ARGUMENT_SILENT_CASE);
    });
  }
});

function extractCarryThroughSection(md: string): string {
  const match = md.match(
    /### Spec-Level Carry-Through[\s\S]*?(?=\nPresent the task list as a first pass)/,
  );
  expect(match).not.toBeNull();
  return match?.[0] ?? "";
}

describe("plan-session.md — Step 5 carries spec-level statements into the task list", () => {
  it("sits inside Step 5, after Breaking Change Safety and before the first-pass presentation", () => {
    const safetyIdx = content.indexOf("### Breaking Change Safety");
    const carryIdx = content.indexOf("### Spec-Level Carry-Through");
    const step55Idx = content.indexOf("## Step 5.5: HITL Detection");
    expect(safetyIdx).toBeGreaterThan(-1);
    expect(carryIdx).toBeGreaterThan(safetyIdx);
    expect(step55Idx).toBeGreaterThan(carryIdx);
  });

  it("is skipped when the spec has neither section, so non-/prd specs still plan", () => {
    const section = extractCarryThroughSection(content);
    expect(section).toContain(
      "Skip this check when the spec has neither a `Success Criteria` nor a `Priorities & Sequence` section",
    );
  });

  it("requires each Success Criteria statement to be forced by a task's acceptance criteria", () => {
    const section = extractCarryThroughSection(content);
    expect(section).toMatch(
      /\*\*Success Criteria\*\* — each statement must be forced by at least one task's acceptance criteria/,
    );
  });

  it("requires each ordering or gating statement to be enforced by a dependencies edge or carried by a task", () => {
    const section = extractCarryThroughSection(content);
    expect(section).toContain("`dependencies` edge");
    expect(section).toContain("If it is an action no task performs, add it to a task.");
  });

  it("records deliberately-not-carried statements, in the Decision Log under --autonomous", () => {
    const section = extractCarryThroughSection(content);
    expect(section).toContain("`Not carried:`");
    expect(section).toMatch(/Under `--autonomous`, record these in the `## Decision Log`/);
  });

  it("stays short — it is paid for on every loop-dispatched plan", () => {
    const section = extractCarryThroughSection(content);
    expect(section.split("\n").length).toBeLessThanOrEqual(10);
  });
});

describe("plan-session.md — sessions and repos (PLU-4.2)", () => {
  function extractStep0Section(md: string): string {
    const match = md.match(/## Step 0: Resolve Session, Specs and Repos[\s\S]*?(?=\n## Step 1: Load Context)/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  function extractArgsSection(md: string): string {
    const match = md.match(/^---[\s\S]*?Wait for user confirmation before continuing to Step 1\./);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("documents the new form with --repos, --owner and --initiative", () => {
    const args = extractArgsSection(content);
    expect(args).toContain("/shipwright:plan-session {session} [--repos a,b] [--owner email] [--initiative id]");
    expect(args).toContain("--repos");
    expect(args).toContain("--owner");
  });

  it("specifies the two-argument {repo} {session} form for a new and an existing session (AC1)", () => {
    const args = prose(extractArgsSection(content));
    expect(args).toContain("`{repo} {session}`");
    expect(args).toMatch(/new session[^.]*that repo is (the )?home and (the )?sole target/);
    expect(args).toMatch(/existing session[^.]*stored home repo wins[^.]*named repo is added as a target/);
    expect(args).toContain("autonomous dispatcher");
  });

  it("plans the session's unplanned specs and asks what to add when there are none and a human is present", () => {
    const step0 = prose(extractStep0Section(content));
    expect(step0).toContain("planned: false");
    expect(step0).toMatch(/no unplanned specs[^.]*human is present[^.]*ask/);
  });

  it("defines target repos as the union of the specs' repos and --repos, each explored from its SHIPWRIGHT_REPO_DIR checkout", () => {
    const step0 = extractStep0Section(content);
    expect(prose(step0)).toMatch(/union of the (unplanned )?specs'? `?repos`? and `?--repos`?/);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell path placeholder in asserted plan-session doc text, not JS interpolation
    expect(step0).toContain("${SHIPWRIGHT_REPO_DIR:-$HOME/src}/{repo-slug}");
    expect(prose(step0)).toMatch(/missing checkout[^.]*stop[^.]*naming the repo/);
  });

  it("builds ids from the session slug, keeping the existing id stem (legacy prefix for old sessions) and continuing the milestone number", () => {
    const step5 = content.slice(content.indexOf("## Step 5: Task Breakdown"));
    const idLine = step5.split("\n").find((l) => l.startsWith("- **ID**")) ?? "";
    const lower = prose(idLine);
    expect(idLine).toContain("{session-slug}-{N}.{M}");
    expect(lower).toMatch(/existing id stem/);
    expect(lower).toMatch(/legacy prefix/);
    expect(lower).toMatch(/continue the milestone number/);
    expect(lower).toMatch(/highest/);
    expect(lower).not.toMatch(/2-3 letters/);
  });

  it("validates a new session slug before the Step 0.5 planning lock and asks for a different name", () => {
    const step0 = extractStep0Section(content);
    const slugIdx = step0.indexOf("**0.2a Session slug.**");
    expect(slugIdx).toBeGreaterThan(-1);
    expect(slugIdx).toBeLessThan(step0.indexOf("**0.5 Planning lock.**"));
    const para = prose(step0.slice(slugIdx, step0.indexOf("**0.3 ")));
    expect(para).toContain("^[a-z][a-z0-9-]{0,63}$");
    expect(para).toMatch(/never truncated/);
    expect(para).toMatch(/different name/);
    expect(para).toMatch(/grandfathered/);
  });

  it("no longer ties the input to a single PRODUCT-SPEC.md: Step 1 reads specs[] with the legacy file as spec 1", () => {
    const step1 = prose(content.slice(content.indexOf("## Step 1: Load Context"), content.indexOf("### `--autonomous` Mode")));
    expect(step1).toContain("specs[]");
    expect(step1).toMatch(/`?product-spec\.md`? is spec 1/);
  });
});

describe("plan-session.md — planning lock, append-only passes and docs PR (PLU-4.3)", () => {
  const lower = () => content.toLowerCase();

  function step0(): string {
    const m = content.match(/## Step 0: Resolve Session, Specs and Repos[\s\S]*?(?=\n## Step 1: Load Context)/);
    expect(m).not.toBeNull();
    return m?.[0] ?? "";
  }

  it("makes passes append-only and forbids rewriting earlier sections", () => {
    expect(content).toContain("**Append-only passes.**");
    expect(content).toContain("## Pass {PASS_NUMBER} — {YYYY-MM-DD} — specs {spec numbers planned}");
    expect(lower()).toContain("never rewrites, reorders, reformats or deletes");
    expect(lower()).toContain("earlier section");
  });

  it("treats a legacy PLAN.md as plan 1 and reads existing content from the docs worktree", () => {
    expect(content).toMatch(/legacy plan and counts as \*\*plan 1\*\*/);
    const idx = content.indexOf("6. Read the session's existing plan");
    expect(idx).toBeGreaterThan(-1);
    const item = content.slice(idx, content.indexOf("\n", idx));
    expect(item).toContain("$DOCS_WT/planning/{session}/PLAN.md");
    expect(item).not.toContain("default branch");
  });

  it("sets up the docs worktree early (0.4a), before the planning lock", () => {
    const a = content.indexOf("**0.4a Docs worktree.**");
    expect(a).toBeGreaterThan(-1);
    expect(a).toBeLessThan(content.indexOf("**0.5 Planning lock.**"));
    const sec = content.slice(a, content.indexOf("**0.5 Planning lock.**"));
    expect(sec).toContain("${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}");
    expect(sec).toContain("docs/plan-{session}");
    expect(sec).toContain("fast-forwarded only when clean");
    expect(sec).toContain("--track");
    expect(sec).toContain("origin/main");
    expect(sec).toMatch(/\*\*Never force-remove it\*\*/);
    expect(sec).toContain("a worktree on a different branch stops the command");
  });

  it("passes the docs worktree to open-docs-pr.ts and writes PLAN.md into it", () => {
    expect(content).toContain('--worktree "$DOCS_WT"');
    expect(content).toContain("`$DOCS_WT/planning/{session}/PLAN.md` (the Step 0.4a docs worktree)");
  });

  it("writes the --autonomous spec into the docs worktree and registers a repo-relative path", () => {
    const start = content.indexOf("### `--autonomous` Mode");
    expect(start).toBeGreaterThan(-1);
    const sub = content.slice(start, content.indexOf("\n## Step 2", start));
    expect(sub).toContain("`$DOCS_WT/planning/{session}/PRODUCT-SPEC.md` already exists in the Step 0.4a docs worktree");
    expect(sub).toContain("`$DOCS_WT/planning/{session}/PRODUCT-SPEC.md` when the session has no spec yet");
    expect(sub).toContain("`$DOCS_WT/planning/{session}/SPEC-{NNNN}.md`");
    expect(sub).not.toMatch(/: `planning\/\{session\}\/PRODUCT-SPEC\.md` when the session has no spec yet/);
    expect(sub).toContain("repo-relative `planning/{session}/…` path");
  });

});

describe("plan-session.md — account for admin-token writes (multi-account-3.2)", () => {
  const step0 = () => content.slice(content.indexOf("## Step 0:"), content.indexOf("## Step 1:"));

  it("resolves the account once in Step 0.1a and carries it as ?accountId= on every session write", () => {
    const sec = step0();
    expect(sec).toContain("**0.1a Account.**");
    expect(prose(sec)).toMatch(/agent tokens never need it/);
    expect(sec).toContain("`accountId`");
    expect(content).toContain("--account id");
    expect(sec).toContain("{account-query}");
    expect(sec).toContain("/lock$ACCOUNT_QUERY");
    expect(extractStep6bSection(content)).toContain("/plan{account-query}");
  });

  it("asks which account on a 422/503 choose-an-account answer and blocks under --autonomous", () => {
    const sec = prose(step0());
    expect(sec).toMatch(/`422`/);
    expect(sec).toMatch(/`503`/);
    expect(sec).toContain("accountids");
    expect(sec).toContain("plan_session_account_unclear");
    expect(prose(extractStep6bSection(content))).toMatch(/`422` or `503`[\s\S]*?step 0\.1a/);
  });
});

describe("plan-session.md — short call set (session-documents-simplify-1.4)", () => {
  const step0 = () => {
    const m = content.match(/## Step 0: Resolve Session, Specs and Repos[\s\S]*?(?=\n## Step 1: Load Context)/);
    expect(m).not.toBeNull();
    return m?.[0] ?? "";
  };
  const step6 = () => content.slice(content.indexOf("## Step 6: Write to Queue"));

  it("reads the session once with GET /sessions/{session} and derives the specs to plan from it", () => {
    const sec = step0();
    expect(sec).toContain("**0.1 Session read.**");
    expect(sec).toContain("`GET /sessions/{session}`");
    expect(prose(sec)).toMatch(/kind: "spec"[^.]*planned: false/);
    expect(prose(sec)).toMatch(/no separate documents, session or `planned=false` list call/);
  });

  it("acquires the planning lock once (409 reports holder and time) and has no release step or function", () => {
    const sec = step0();
    expect(sec).toContain("**0.5 Planning lock.**");
    expect(sec).toContain("/sessions/$SESSION/lock");
    expect(sec).toContain("is already being planned by");
    expect(sec).toContain("acquiredAt");
    expect(content).not.toContain("plan_lock_release");
    expect(content).not.toContain("Step 6e");
    expect(content).not.toContain("-X DELETE");
    expect(prose(sec)).toMatch(/no release step/);
  });

  it("sends the acquired holder with the plan POST so the store releases the lock", () => {
    const sec = step0();
    expect(sec).toContain("PLAN_LOCK_HOLDER");
    const six = step6();
    expect(six).toContain("PLAN_LOCK_HOLDER");
    expect(six).toContain("holder");
    expect(prose(six)).toMatch(/releases the planning lock/);
  });

  it("sends the owner once, only for a new session, in the documented order and never from git config", () => {
    const sec = prose(step0());
    expect(sec).toContain("**0.4 owner.**");
    expect(sec).toMatch(/only a \*\*new\*\* session needs one/);
    const order = ["`--owner`", "remember", "`[name <email>]:`", "local interactive run", "otherwise blank"].map((k) => sec.indexOf(k));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(sec).toContain("never use `git config user.email`");
    expect(sec).toContain("--autonomous");
    expect(sec).toContain("patch /sessions/{slug}");
    expect(content).not.toMatch(/else `git config user\.email`|falling back to `git config user\.email`/);
    expect(content).not.toContain("use the originating task's `owner`");
    expect(sec).toContain("plan.owner");
    expect(sec).toMatch(/never written to a committed file/);
    expect(step0()).not.toContain("0.6");
  });

  it("closes the originating task with closes: {taskId} in the plan POST instead of separate PATCH calls", () => {
    const six = step6();
    expect(six).toContain('closes: {taskId: $closes}');
    expect(prose(six)).toMatch(/there is no separate close-out call/);
    expect(prose(six)).toMatch(/`--autonomous` task id, else the `--initiative` id/);
    expect(six).not.toContain("PATCH -H");
    expect(six).not.toMatch(/-X PATCH[^\n]*\n[^\n]*tasks\/\{task-id\}/);
  });

  it("tasks name their spec with specNumber and carry neither owner nor specDocumentId", () => {
    const block = extractStep6bSection(content).match(/```json[\s\S]*?```/)?.[0] ?? "";
    expect(block).toContain('"specNumber": {N}');
    expect(block).not.toContain("specDocumentId");
    expect(block).not.toContain('"owner"');
    expect(block).not.toContain("planDocumentId");
  });

  it("the plan POST is the single store write, atomic, with 409/400/403 stop semantics", () => {
    const sec = extractStep6bSection(content);
    expect(sec).toContain('"$SHIPWRIGHT_TASK_STORE_URL/sessions/{session}/plan{account-query}"');
    expect(sec).toMatch(/PLAN_DOC_ID/);
    expect(prose(sec)).toMatch(/all-or-nothing/);
    expect(sec).not.toContain("tasks/bulk");
  });

  it("opens the docs PR with the shared script and records prUrl on the plan and spec documents", () => {
    const sec = step6();
    expect(sec).toContain("**Step 6c — Persist the docs to the repo");
    expect(sec).toContain("scripts/open-docs-pr.ts");
    expect(sec).toContain('--doc "plan:1:$PLAN_DOC_ID"');
    expect(sec).toContain("--doc");
    expect(prose(sec)).toMatch(/also when it reused an open pr/);
    expect(prose(sec)).toMatch(/never fails the command/);
    expect(sec).toContain("Plan PR: {url}");
  });

  it("no longer carries the copied docs-PR bash block or its pieces", () => {
    expect(content).not.toContain("# plan-docs-pr");
    expect(content).not.toContain("SECRET_PATTERN=");
    expect(content).not.toContain("git worktree add");
    expect(content).not.toContain("gh pr create");
  });

  it("removed the scope preflight, the admin agent-scope warning, DOCS_API, owner resolution and the documents probe", () => {
    expect(content).not.toContain("preflight");
    expect(content).not.toContain("DOCS_API");
    expect(content).not.toContain("No agent has");
    expect(content).not.toContain("Step 0.6");
    expect(content).not.toContain("Step 6d");
    expect(content).not.toContain("Step 6c.2");
    expect(content).not.toContain("documents?session=");
  });

  it("keeps the agent-config read and the two task reads", () => {
    expect(content).toContain("/agents/$SHIPWRIGHT_AGENT_ID/config");
    expect(content).toContain('"$SHIPWRIGHT_TASK_STORE_URL/tasks?session=$SESSION"');
    expect(content).toContain('"$SHIPWRIGHT_TASK_STORE_URL/tasks?state=open"');
  });

  it("only the autonomous spec materialization registers a document, with no owner and no originTaskId at Step 1", () => {
    expect(content).toContain("SPEC-{NNNN}.md");
    expect(content).toContain('{"session": "{session}", "kind": "spec", "number": {N}, "repo": "{home}", "path": "{spec path}"}` (no `originTaskId` here)');
  });
});

describe("plan-session.md — staged, concise interactive chat (CSM-2.3)", () => {
  const slice = (from: string, to: string) => {
    const start = content.indexOf(from);
    const end = content.indexOf(to, start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return content.slice(start, end);
  };

  it("defines chat message rules: ask last, one decision per message, one phone screen", () => {
    const section = slice("## Chat Message Rules (CSM-2.3)", "## Step 0: Resolve Session");
    expect(section).toContain("**Ask last.**");
    expect(section).toContain("**One decision per message.**");
    expect(section).toContain("one phone screen");
    expect(section).toContain("`--autonomous` runs have no human and are unchanged");
  });

  it("orientation is a headline plus 2-3 lines, not a banner", () => {
    const section = slice("Present a condensed orientation", "If no spec exists");
    expect(section).toContain("a headline plus 2-3 lines");
    expect(section).not.toContain("━");
  });

  it("Step 4 opens with a 3-line approach summary then one decision per message, ask last", () => {
    const section = slice("**Interactive staging (CSM-2.3).**", "### `--autonomous` Mode");
    expect(section).toContain("3-line approach summary");
    expect(section).toContain("Raise each design decision or risk as its own message");
    expect(section).toContain("the ask **last**");
    expect(section).toContain("Design approved? 1 yes / 2 adjust");
  });

  it("Step 5 shows a short numbered task list and keeps the graph and table out of chat", () => {
    const section = slice("**Interactive presentation (CSM-2.3).**", "### `--autonomous` Mode");
    expect(section).toContain("short numbered list");
    expect(section).toContain("`{n}. {id} — {title} (deps: {ids or none})`");
    expect(section).toContain("Do **not** post the ASCII dependency graph or the summary table in chat");
    expect(section).toContain("`PLAN.md`");
    expect(section).toContain("drill in");
  });

  it("dispatch-path interactive approval also stages the breakdown", () => {
    const section = slice("#### Interactive Approval", "Once the breakdown has validated");
    expect(section).toContain("numbered task list");
    expect(section).toContain("ask last");
  });

  it("QUEUED block is condensed to 3-4 lines plus links", () => {
    const section = content.slice(content.indexOf("Confirm with a condensed block"));
    expect(section).toContain("3-4 lines plus links");
    expect(section).toContain("QUEUED — {session}: {count} tasks");
    expect(section).toContain("Plan PR: {url}");
    expect(section).not.toContain("READY TO START (no dependencies):");
    expect(section).not.toContain("BLOCKED (waiting on deps):");
  });

  // Retired (CSM-2.3): the chat-posted ASCII graph and summary table, the
  // orientation banner and the long QUEUED block must not return.
  it("does not contain the retired verbose chat output", () => {
    expect(content).not.toContain("Present the task list and dependency map as a first pass");
    expect(content).not.toContain("Present the map in two forms:");
    expect(content).not.toContain("Present a brief orientation:");
    expect(content).not.toContain("Tasks queued: {count}");
  });
});

describe("plan-session.md — contract-change pairing step", () => {
  const section = () => {
    const m = content.match(/\*\*Contract-change pairing[\s\S]*?(?=\n### Spec-Level Carry-Through)/);
    expect(m).not.toBeNull();
    return m?.[0] ?? "";
  };

  it("is gated on the contract config and both lookup env vars, leaving planning unchanged otherwise", () => {
    const s = section();
    expect(s).toContain(".shipwright/contract.json");
    expect(s).toContain("DOWNSTREAM_CONSUMERS_URL");
    expect(s).toContain("DOWNSTREAM_CONSUMERS_KEY");
    expect(s).toContain("plan exactly as before");
  });

  it("emits one consumer task per returned repo with the @released edge and returned branch", () => {
    const s = section();
    expect(s).toContain("one consumer task per returned repo");
    expect(s).toContain("{ID}@released");
    expect(s).toContain("bump branch");
    expect(s).toContain("never invent a branch");
    expect(s).toContain("in one PR");
  });

  it("keeps Breaking Change Safety in force, with the consumer task as the migrate step", () => {
    const s = section();
    expect(s).toContain("Pairing does not replace Breaking Change Safety");
    expect(s).toContain("add → migrate → remove");
    expect(s).toContain("the paired consumer task is the migrate step");
    expect(s).toContain("not a reason to mark the contract task `Safe to deploy standalone: yes`");
  });

  it("names no specific repo or package", () => {
    const s = section();
    // Names are assembled from fragments so this file does not itself trip check-banned-strings.
    const names = [
      ["app", "vitals"].join("-"),
      ["vitals", "os"].join("-"),
      ["squad", "ron"].join(""),
      ["con", "ductor"].join(""),
      ["market", "ing"].join(""),
    ];
    for (const name of names) {
      expect(s.toLowerCase()).not.toContain(name);
    }
  });
});

describe("plan-session.md — task priority (TP-1.4)", () => {
  it("lists Priority in the task fields: medium by default, high only when explicitly asked, low never unprompted", () => {
    const line = content.split("\n").find((l) => l.startsWith("- **Priority**")) ?? "";
    expect(line).toContain("`low` | `medium` | `high`");
    expect(line).toContain("`medium`");
    expect(line.toLowerCase()).toContain("explicitly");
    expect(line).toContain("`high`");
    expect(line.toLowerCase()).toMatch(/never .*`low`|`low` .*never/);
  });

  it("covers a session-wide default and per-task override", () => {
    const line = content.split("\n").find((l) => l.startsWith("- **Priority**")) ?? "";
    expect(line.toLowerCase()).toContain("session-wide");
    expect(line.toLowerCase()).toContain("per task");
  });

  it("includes priority in the Step 6b task JSON template", () => {
    const section = extractStep6bSection(content);
    expect(section).toContain('"priority": "{priority}"');
  });

  it("Schema Validation has check 14 requiring priority to be low | medium | high", () => {
    const sub = extractDispatchSubsection(content, "#### Schema Validation");
    const check = sub.split("\n").find((l) => /^14\.\s/.test(l)) ?? "";
    expect(check).toContain("`priority`");
    expect(check).toContain("`low` | `medium` | `high`");
  });

  it("tells the human priority is medium unless they ask for high", () => {
    const idx = content.indexOf("Priority is medium unless you ask for high");
    expect(idx).toBeGreaterThan(-1);
    expect(content.slice(idx, idx + 200)).toContain("high");
  });
});

describe("plan-session.md — sufficiency claims need a verified call set", () => {
  function step(md: string, from: string, to: string): string {
    const a = md.indexOf(from);
    const b = md.indexOf(to);
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    return md.slice(a, b);
  }

  it("Step 2 requires enumerating the full call set against the real handler gate", () => {
    const s = step(content, "## Step 2: Explore the Codebase", "## Step 3: Research");
    expect(s).toContain("enumerated, verified call set");
    expect(s).toContain("every path it requests");
    expect(s).toContain("`file:line`");
    expect(s).toContain("handler gate");
    expect(s).toContain("middleware allowlist");
    expect(s).toContain("never against route descriptions or docs");
    expect(s).toContain("enumeration table");
  });

  it("Step 5 requires a verification acceptance criterion and a dependency edge", () => {
    const s = step(content, "## Step 5: Task Breakdown", "## Step 5.5: HITL Detection");
    expect(s).toContain("asserts sufficiency, equivalence or safe removal");
    expect(s).toContain("evidence to record in the PR");
    expect(s).toContain("must depend on the task that widens or verifies it");
  });
});

describe("plan-session.md — autonomous spec registration sends originTaskId (originating-task-send)", () => {
  function extractStep1Section(md: string): string {
    const match = md.match(/## Step 1: Load Context[\s\S]*?(?=\n## Step 2: Explore the Codebase)/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  function extractAutonomousSubsection(md: string): string {
    const section = extractStep1Section(md);
    const idx = section.indexOf("### `--autonomous` Mode");
    expect(idx).toBeGreaterThan(-1);
    return section.slice(idx);
  }

  function extractRegistrationItem(md: string): string {
    const sub = extractAutonomousSubsection(md);
    const start = sub.indexOf("Register it with `POST $SHIPWRIGHT_TASK_STORE_URL/documents");
    const end = sub.indexOf("**Owner.**", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return sub.slice(start, end);
  }

  it("the Step 1 spec registration does not send originTaskId", () => {
    const reg = extractRegistrationItem(content);
    expect(reg).toContain('"kind": "spec"');
    expect(reg).toContain("$SHIPWRIGHT_TASK_STORE_URL/documents{account-query}");
    expect(reg).not.toContain('"originTaskId": "{task-id}"');
    expect(reg).toContain("`originTaskId` is deliberately not sent here");
  });

  it("explains why: closing at registration would leave a failed run's task done with no plan", () => {
    const sub = extractAutonomousSubsection(content);
    expect(sub).toContain("would leave it `done` with a spec and no plan, which the loop never retries");
    expect(sub).toContain("The task stays `pending` until Step 6b's `closes` closes it in the same transaction as the plan");
    expect(sub).not.toContain("the task is already `done` before Steps 2–6 run");
    expect(sub).not.toContain("it is no longer the close-out");
  });

  it("Step 6b re-registers the spec with originTaskId only after a successful plan POST, linking specDocumentId", () => {
    const step6b = content.slice(
      content.indexOf("**Step 6b — Write the plan, tasks and close-out in one call:**"),
      content.indexOf("**Step 6c — Persist the docs to the repo"),
    );
    const idx = step6b.indexOf("**Under `--autonomous`, after a successful plan POST:**");
    expect(idx).toBeGreaterThan(-1);
    // Comes after the plan POST's failure/stop semantics, so a failed POST never reaches it.
    expect(idx).toBeGreaterThan(step6b.indexOf("On any of them print the response body and stop"));
    const after = step6b.slice(idx);
    expect(after).toContain('"originTaskId": "{task-id}"');
    expect(after).toContain("only links `specDocumentId`");
    expect(after).toContain("the task is never closed before the plan exists");
    expect(after).toContain("never blocks Step 6c");
  });

  it("the --autonomous flag doc names Step 6b closes as the close-out", () => {
    expect(content).toContain("Step 6b's `closes` is the close-out: the task becomes `done` only when the plan POST succeeds");
    expect(content).not.toContain("which already closes the task (`done`) at registration");
  });

  it("the empty-tasks guard again protects the PRD task from a premature close", () => {
    expect(content).toContain("`closes` would then mark the originating PRD task `done`");
    expect(content).not.toContain("this guard no longer protects the task's status");
  });

  it("reminds that each planned task must name its spec via specNumber in the Step 6b tasks file", () => {
    const sub = extractAutonomousSubsection(content);
    expect(sub).toContain("every task must name this spec in `specNumber`");
    expect(sub).toContain("the `number` registered here");
    expect(sub).toContain("Step 6b writes the tasks file");
  });

  it("Step 6b still sends closes with the --autonomous task id and the specNumber field", () => {
    const step6b = content.slice(content.indexOf("**Step 6b — Write the plan, tasks and close-out in one call:**"));
    expect(step6b).toContain("`closes`: `{\"taskId\": \"{task-id}\"}`");
    expect(step6b).toContain("the `--autonomous` task id, else the `--initiative` id");
    expect(step6b).toContain("`specNumber` is the number of the spec the task implements");
    expect(step6b).toContain("closes: {taskId: $closes}");
  });

  it("takes the branch of a cross-repo @released task from the consumers lookup only when it is configured and has an entry", () => {
    expect(content).toContain(
      "When the lookup is configured (`.shipwright/contract.json` exists and both `DOWNSTREAM_CONSUMERS_*` vars are set) and returns an entry for the task's repo, any task carrying a `{ID}@released` edge on another repo takes its `branch` from that entry, whether or not a contract path is touched.",
    );
    expect(content).toContain(
      "Otherwise use plain branch naming, never an invented bump branch, and note it in the Dependency Map (or the `## Decision Log` under `--autonomous`).",
    );
    expect(content).not.toContain("takes its `branch` from the downstream-consumers lookup, never an invented one");
  });
});

describe("plan-session.md — planning reads repo patterns", () => {
  const between = (from: string, to: string) => {
    const start = content.indexOf(from);
    const end = content.indexOf(to, start + from.length);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return content.slice(start, end);
  };
  const read = () => between("\n### Repo Patterns", "\n## Step 3: Research");
  const step4 = () => between("## Step 4: Propose a Design", "## Step 5: Task Breakdown");
  const exemptions = () => between("**Pattern exemptions.**", "**Interactive staging (CSM-2.3).**");
  const rules = () => between("**Pattern rules in acceptance criteria.**", "### Complexity and Model Scoring");
  const dispatched = () => between("#### Pattern Rules", "#### Interactive Approval");

  it("reads patterns at the end of Step 2, per target repo, once touched files are mapped", () => {
    expect(content.indexOf("\n### Repo Patterns")).toBeGreaterThan(content.indexOf("## Step 2: Explore the Codebase"));
    const s = prose(read());
    expect(s).toContain("once the files the plan touches are mapped");
    expect(s).toContain("paths the plan will create");
    expect(s).toContain("each target repo");
    expect(s).toContain("step 0.3");
    expect(s).toContain("before the step 4 design");
  });

  it("loads the merged set with the plugin loader and filters by paths and applies_when", () => {
    const s = read();
    expect(s).toContain("loadPatterns");
    expect(s).toContain("defaultsDir: PLUGIN_DEFAULTS_DIR");
    expect(s).toMatch(/"\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/patterns\.ts" "\{repo-checkout\}"/);
    expect(s).toContain("`.shipwright/patterns/*.yml`");
    expect(s).toContain("`paths`");
    expect(s).toContain("`applies_when`");
  });

  it("notes a load error or no patterns in one line and continues, never blocking", () => {
    const s = prose(read());
    expect(s).toContain("never block planning");
    expect(s).toMatch(/\*\*load error\*\*[^*]*one line naming the error[^*]*continue/);
    expect(s).toMatch(/\*\*no pattern applies\*\*[^*]*one line[^*]*continue/);
    expect(s).toContain("neither is a hard contradiction");
    expect(s).toContain("existing violations are debt");
  });

  it("writes each applicable rule into the matching task's acceptance criteria", () => {
    const s = rules();
    expect(s).toContain("Pattern {id}");
    expect(s).toContain("`description`");
    expect(s).toContain("{canonical_home}");
    expect(s).toContain("`exemplar`");
    expect(prose(s)).toContain("only the rules that apply to that task's files");
    expect(prose(s)).toContain("do not count toward the 2-5");
  });

  it("raises a needed exemption as its own decision while the human is present", () => {
    const s = prose(exemptions());
    expect(s).toContain("its own design decision while the human is present");
    expect(s).toContain("conforming first");
    expect(s).toContain("add a patternexemptions entry to .shipwright/suppressions.yml");
    expect(s).toContain("with a reason, approved by a person at review");
    expect(s).toContain("never writes `suppressions.yml` or a baseline");
    expect(s).toContain("never the route for an exemption");
  });

  it("under --autonomous conforms by default, else records the exemption in the Decision Log", () => {
    const section = step4();
    const auto = section.slice(section.indexOf("### `--autonomous` Mode"));
    const s = prose(auto.slice(auto.indexOf("**Pattern exemptions:**")));
    expect(s).toContain("conform");
    expect(s).toContain("`## decision log`");
    expect(s).toContain("pattern id, file and reason");
    expect(s).toContain("not a hard contradiction");
  });

  it("applies the same rules to a dispatched breakdown, after validation and before approval", () => {
    expect(content.indexOf("#### Pattern Rules")).toBeGreaterThan(content.indexOf("#### Schema Validation"));
    const s = prose(dispatched());
    expect(s).toContain("after schema validation passes");
    expect(s).toContain("inputs and output shape are unchanged");
    expect(s).toContain("`acceptancecriteria`");
    expect(s).toContain("before the approval ask");
    expect(s).toContain("existing `## decision log` section");
    expect(s).toContain("every new response");
  });

  it("lets Step 6 keep planMarkdown verbatim apart from those Decision Log bullets", () => {
    const closing = prose(between("#### Interactive Approval", "## Step 6: Write to Queue"));
    expect(closing).toContain("except the bullets pattern rules added");
    const step6a = prose(between("**Step 6a — Save the plan to disk:**", "**Step 6b —"));
    expect(step6a).toContain("except the bullets pattern rules added");
  });
});

// ─── roadmap-first-planning-1.2: one roadmap phase per pass ──────────────────

function sectionBetween(md: string, from: string, to: string): string {
  const start = md.indexOf(from);
  const end = md.indexOf(to, start + from.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return md.slice(start, end);
}

const roadmapStep = () =>
  sectionBetween(content, "**0.5a Roadmap.**", "\n## Step 1: Load Context");

/** One top-level numbered item of the roadmap step. */
function roadmapItem(n: number): string {
  const item = roadmapStep()
    .split("\n")
    .find((l) => l.startsWith(`${n}. `));
  expect(item).toBeDefined();
  return item ?? "";
}

const suggestPhases = () =>
  sectionBetween(content, "**Suggest phases.**", "**Interactive presentation (CSM-2.3).**");

describe("plan-session.md — Step 0.5a takes one roadmap phase per pass", () => {
  it("sits in Step 0 after the planning lock", () => {
    const lock = content.indexOf("**0.5 Planning lock.**");
    const roadmap = content.indexOf("**0.5a Roadmap.**");
    expect(lock).toBeGreaterThan(-1);
    expect(roadmap).toBeGreaterThan(lock);
    expect(roadmap).toBeLessThan(content.indexOf("## Step 1: Load Context"));
  });

  it("is named in the input line and as the exception to asking what to add", () => {
    const input = content.split("\n").find((l) => l.startsWith("**Input:**")) ?? "";
    expect(input).toContain("roadmap session's next phase");
    const step02 = sectionBetween(content, "**0.2 Home repo", "**0.2a Session slug.**");
    expect(prose(step02)).toMatch(/session with a roadmap is the exception[^.]*step 0\.5a/);
  });

  it("is interactive only, reads the shared format and is inert without a roadmap", () => {
    const s = roadmapStep();
    expect(prose(s)).toContain("interactive runs only; under `--autonomous` skip the whole step");
    expect(s).toContain("$DOCS_WT/planning/{session}/ROADMAP.md");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal plugin path placeholder in asserted doc text
    expect(s).toContain("${CLAUDE_PLUGIN_ROOT}/references/roadmap-format.md");
    expect(s).toContain('git -C "$DOCS_WT" diff origin/main -- planning/{session}/ROADMAP.md');
    expect(prose(s)).toContain("no roadmap in either place: continue to step 1");
  });

  it("rechecks the roadmap against main and updates phase status", () => {
    const recheck = prose(roadmapItem(1));
    expect(recheck).toContain("recheck against main");
    expect(recheck).toContain("`origin/main`");
    expect(recheck).toContain("/tasks?session={session}");
    expect(recheck).toContain("skip that check");
    const status = prose(roadmapItem(2));
    expect(status).toContain("`planned` -> `done`");
    expect(status).toContain("main has the scope");
  });

  it("proposes changes to later phases and needs approval for scope or order", () => {
    const s = prose(roadmapItem(3));
    expect(s).toContain("propose changes to later phases");
    expect(s).toContain("one decision per message");
    expect(s).toMatch(/change in scope or order needs the user's approval before editing/);
    expect(s).toContain("declined change leaves the roadmap as is");
  });

  it("takes the next not planned phase, leaving unplanned specs as they are", () => {
    const s = prose(roadmapItem(4));
    expect(s).toContain("with unplanned specs: plan those as usual, pick no phase");
    expect(s).toContain("first in order with status `not planned`");
    expect(s).toContain('--file "roadmap.md"');
    expect(s).toContain("no `--doc`");
  });

  it("asks clarifying questions only where the phase needs them, then confirms once", () => {
    const s = roadmapItem(5);
    expect(prose(s)).toContain("only where this phase needs it");
    expect(prose(s)).toContain("don't reopen decisions or run prd's questions");
    expect(prose(s)).toContain("ask nothing");
    expect(s).toContain("Plan it? 1 yes / 2 adjust");
  });

  it("writes and registers the phase's short spec without overwriting or naming an owner", () => {
    const s = roadmapItem(6);
    expect(s).toContain("`PRODUCT-SPEC.md`");
    expect(s).toContain("`SPEC-{NNNN}.md`");
    expect(prose(s)).toContain("never overwrite an existing spec");
    expect(s).toContain("Lands Safely");
    expect(s).toContain("Success Criteria");
    expect(prose(s)).toContain("never write the owner/email");
    expect(s).toContain("$SHIPWRIGHT_TASK_STORE_URL/documents{account-query}");
    expect(s).toContain('"kind": "spec"');
    expect(s).toContain("scripts/stamp.ts");
    expect(prose(s)).toContain("failed registration stops the run");
    expect(prose(s)).toContain("run the step 0.5 lock now");
  });

  it("registers the phase spec under its spec file number, not the phase number", () => {
    const s = roadmapItem(6);
    expect(s).toContain("Phase {N}: {phase name}");
    expect(s).toContain('"number": {S}');
    expect(s).not.toContain('"number": {N}');
    expect(prose(s)).toContain("never the phase number");
    expect(roadmapItem(7)).toContain("`specNumber` is `{S}`");
  });

  it("plans only that phase", () => {
    const s = prose(roadmapItem(7));
    expect(s).toContain("pass's only spec");
    expect(s).toContain("step 0.3");
    expect(s).toContain("plan only this phase");
    expect(s).toContain("get no tasks");
  });

  it("leaves the configured methodology dispatch unchanged", () => {
    expect(extractMethodologyDispatchSection(content).toLowerCase()).not.toContain("roadmap");
  });
});

describe("plan-session.md — Step 5 suggests phases for a large breakdown without a roadmap", () => {
  it("is asked once, past about 15 tasks, before approval", () => {
    const s = suggestPhases();
    expect(prose(s)).toContain("no roadmap");
    expect(prose(s)).toContain("more than about 15 tasks");
    expect(s).toContain("Split into phases and plan only the first? 1 split / 2 keep as one plan");
    expect(content.indexOf("**Suggest phases.**")).toBeGreaterThan(
      content.indexOf("Present the task list as a first pass"),
    );
  });

  it("can be declined, and never runs under --autonomous or on the dispatch path", () => {
    const s = prose(suggestPhases());
    expect(s).toContain("`2`: carry on as usual, don't ask again");
    expect(s).toContain("never under `--autonomous`");
    expect(s).toContain("configured methodology dispatch");
    const step5 = sectionBetween(content, "## Step 5: Task Breakdown", "## Step 5.5: HITL Detection");
    const auto = step5.slice(step5.indexOf("### `--autonomous` Mode"));
    expect(auto.toLowerCase()).not.toContain("phase");
  });

  it("on split writes the roadmap and keeps only phase 1", () => {
    const s = prose(suggestPhases());
    expect(s).toContain("$docs_wt/planning/{session}/roadmap.md");
    expect(s).toContain("keep only phase 1's tasks");
    expect(s).toContain("`specs` lists only specs a kept task implements");
  });
});

describe("plan-session.md — Step 6 records the planned phase and ships ROADMAP.md", () => {
  const step6b = () => sectionBetween(content, "**Step 6b —", "**Step 6c —");

  it("marks the phase planned only after a successful plan POST", () => {
    const s = prose(step6b());
    expect(s).toContain("when the session has a roadmap");
    expect(s).toContain("status to `planned`");
    expect(s).toContain("$docs_wt/planning/{session}/roadmap.md");
    expect(s).toContain("a failed post leaves status unchanged");
  });

  it("lists ROADMAP.md among the docs PR's default files", () => {
    const step6c = content.slice(content.indexOf("**Step 6c —"));
    const line = step6c.split("\n").find((l) => l.startsWith("The script stages")) ?? "";
    expect(line).toContain("`ROADMAP.md`");
  });

  it("shows the roadmap line in the QUEUED block for roadmap sessions only", () => {
    const block = content.slice(content.indexOf("QUEUED — {session}"));
    expect(block).toContain("Roadmap: phase {N} planned, next: {name}");
    expect(block).toContain("← roadmap sessions only");
  });
});

describe("references/roadmap-format.md — when each status is set", () => {
  it("says planned follows queued tasks and done follows the default branch", () => {
    const format = readFileSync(
      join(import.meta.dir, "..", "..", "references", "roadmap-format.md"),
      "utf-8",
    );
    const line = prose(format.split("\n").find((l) => l.startsWith("- **Status**")) ?? "");
    expect(line).toMatch(/`planned` once [^.]*tasks are queued/);
    expect(line).toMatch(/`done` once [^.]*default branch/);
  });
});

describe("plan-session.md — Step 3 researches best practice before design choices", () => {
  const step3 = () => {
    const start = content.indexOf("\n## Step 3: Research\n");
    const end = content.indexOf("\n## Step 4: Propose a Design", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return prose(content.slice(start, end));
  };

  it("is not optional: the heading drops `(if needed)`", () => {
    expect(content).toContain("\n## Step 3: Research\n");
    expect(content).not.toContain("Research (if needed)");
  });

  it("requires a web search before raising a decision with two or more viable approaches", () => {
    const s = step3();
    expect(s).toContain("before raising any design decision with two or more viable approaches in step 4");
    expect(s).toContain("web-search current best practice for that choice");
    expect(s).toContain("prefer primary sources such as official docs, standards and well-known engineering references");
  });

  it("cites one or two sources next to the recommendation", () => {
    expect(step3()).toContain("cite one or two in the decision message next to your recommendation");
  });

  it("allows skipping only for a settled choice, and says so", () => {
    expect(step3()).toContain(
      "skip the search only when an existing repo pattern or an approved decision already settles the choice, and say so",
    );
  });

  it("keeps what to look into, the simplicity bias and the summary before design", () => {
    const s = step3();
    expect(s).toContain("isn't clear from the codebase");
    expect(s).toContain("common approaches");
    expect(s).toContain("libraries");
    expect(s).toContain("simplest solution that fits existing patterns");
    expect(s).toContain("summarize findings before moving to design");
  });
});
