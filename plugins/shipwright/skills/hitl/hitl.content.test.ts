import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HITL_MD_PATH = join(import.meta.dir, "SKILL.md");

let content: string;

beforeAll(() => {
  content = readFileSync(HITL_MD_PATH, "utf-8");
});

function extractStep6Section(md: string): string {
  const match = md.match(/## Step 6[\s\S]*$/);
  expect(match).not.toBeNull();
  return match?.[0] ?? "";
}

function extractSuppressionSubStep(md: string): string {
  const match = md.match(
    /### 6a\. Offer Gitleaksignore Suppression[\s\S]*?(?=\n### 6b\.)/,
  );
  expect(match).not.toBeNull();
  return match?.[0] ?? "";
}

function extractMarkTaskDoneSubStep(md: string): string {
  const match = md.match(/### 6c\. Mark Task Done[\s\S]*$/);
  expect(match).not.toBeNull();
  return match?.[0] ?? "";
}

function extractFindingsSuppressionSubStep(md: string): string {
  const match = md.match(
    /### 6b\. Offer Findings Suppression[\s\S]*?(?=\n### 6c\.)/,
  );
  expect(match).not.toBeNull();
  return match?.[0] ?? "";
}

describe("hitl.md — findings suppression close-out step (FPS-2.1)", () => {
  it("has a 6b step between 6a and 6c", () => {
    expect(content).toContain("### 6b. Offer Findings Suppression");
  });

  it("maps contract-driven rules to a contract suppression", () => {
    const s = extractFindingsSuppressionSubStep(content);
    expect(s).toContain(
      "| `access-control-*`, `sast-finding` | `contract` | `class` + `path` |",
    );
  });

  it("maps image-cve to a grype suppression", () => {
    const s = extractFindingsSuppressionSubStep(content);
    expect(s).toContain("| `image-cve` | `grype` | `cve` + `package` |");
  });

  it("limits contract suppressions to accepted_risk with expires", () => {
    const s = extractFindingsSuppressionSubStep(content);
    expect(s).toContain(
      "For the `contract` rule\nonly `accepted_risk` (with `expires`) is valid",
    );
  });

  it("drafts false_positive and accepted_risk entries for osv/grype/posture/entropy rules", () => {
    const s = extractFindingsSuppressionSubStep(content);
    for (const t of [
      "false_positive",
      "accepted_risk",
      "osv-cve",
      "grype-cve",
      "posture-",
      "entropy",
    ]) {
      expect(s).toContain(t);
    }
    expect(s).toContain(".shipwright/suppressions.yml");
  });

  it("defaults accepted_risk to a 90-day expiry and never expires false_positive", () => {
    const s = extractFindingsSuppressionSubStep(content);
    expect(s).toContain("90 days");
    expect(s).toContain("never expires");
  });

  it("validates with the FPS-1.1 script and confirms with the human before opening a PR", () => {
    const s = extractFindingsSuppressionSubStep(content);
    expect(s).toContain("scripts/suppressions.ts");
    expect(s.toLowerCase()).toContain("confirm with the human");
    expect(s).toContain("open a small PR");
  });

  it("skips entirely for other close-out outcomes, leaving them unchanged", () => {
    const s = extractFindingsSuppressionSubStep(content);
    expect(s).toContain("skip this sub-step entirely");
    expect(s).toContain("fixed");
  });

  it("does not use line numbers in match keys", () => {
    expect(extractFindingsSuppressionSubStep(content)).toContain(
      "no line numbers",
    );
  });
});

describe("hitl.md — gitleaksignore suppression sub-step exists (GLB-2.2 AC1)", () => {
  it("contains a Step 6a suppression sub-step section", () => {
    expect(content).toContain("### 6a. Offer Gitleaksignore Suppression");
  });

  it("is gated on parsing Rule: gitleaks-secret or Rule: hardcoded-credential out of TASK_DESC", () => {
    const section = extractSuppressionSubStep(content);
    expect(section).toContain("gitleaks-secret");
    expect(section).toContain("hardcoded-credential");
    expect(section).toContain("Rule:");
  });

  it("skips the sub-step entirely when TASK_DESC has no Rule: line (non-security-fix HITL task)", () => {
    const section = extractSuppressionSubStep(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("no `rule:` line");
    expect(lower).toContain("skip");
  });
});

describe("hitl.md — rotation vs. false-positive are two distinct questions (GLB-2.2 AC1)", () => {
  it("asks which findings are confirmed false positives to suppress, distinct from which were rotated", () => {
    const section = extractSuppressionSubStep(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("false positive");
    expect(lower).toContain("rotat");
  });

  it("never offers suppression for a finding closed via rotation", () => {
    const section = extractSuppressionSubStep(content);
    const lower = section.toLowerCase();
    const hasGuardrail =
      /never (offer(ed)?|suppress(ed)?)[^.]*rotat/.test(lower) ||
      lower.includes("never for rotated credentials") ||
      lower.includes("never for a finding closed via rotation");
    expect(hasGuardrail).toBe(true);
  });

  it("only asks about findings confirmed as false positives as candidates for .gitleaksignore, even when some findings are rotated", () => {
    const section = extractSuppressionSubStep(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("only the false-positive");
  });
});

describe("hitl.md — fingerprint resolution (GLB-2.2)", () => {
  it("documents the gitleaks fingerprint format commit:file:rule:startLine", () => {
    const section = extractSuppressionSubStep(content);
    expect(section).toContain("commit:file:rule:startLine");
  });

  it("handles the case where TASK_DESC already breaks out fingerprints directly", () => {
    const section = extractSuppressionSubStep(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("already");
    expect(lower).toContain("fingerprint");
  });

  it("otherwise asks the human to supply file:line and derive/look up the fingerprint via git blame/git log or the security report", () => {
    const section = extractSuppressionSubStep(content);
    const lower = section.toLowerCase();
    const mentionsLookup =
      lower.includes("git blame") || lower.includes("git log");
    expect(mentionsLookup).toBe(true);
    expect(lower).toContain("patrolfinding");
    expect(lower).not.toContain("security-report.md");
  });
});

describe("hitl.md — worktree → .gitleaksignore → commit → push → PR flow (GLB-2.2 AC2)", () => {
  it("creates a worktree following the standard convention (pull, worktree add, absolute path)", () => {
    const section = extractSuppressionSubStep(content);
    expect(section).toContain("git -C repos/");
    expect(section).toContain("pull");
    expect(section).toContain("worktree add");
    expect(section.toLowerCase()).toContain("absolute");
  });

  it("defines an explicit branch name for the suppression worktree, distinct from the original task's branch", () => {
    const section = extractSuppressionSubStep(content);
    expect(section).toContain("chore/gitleaksignore-suppress-{TASK_ID}");
    const lower = section.toLowerCase();
    expect(lower).toContain("do not reuse that task's branch");
  });

  it("appends confirmed fingerprint lines to the target repo's root .gitleaksignore, creating it if absent", () => {
    const section = extractSuppressionSubStep(content);
    expect(section).toContain(".gitleaksignore");
    const lower = section.toLowerCase();
    expect(lower).toContain("create");
    expect(lower).toContain("append");
  });

  it("each appended line carries a comment citing the HITL task ID and date", () => {
    const section = extractSuppressionSubStep(content);
    expect(section).toContain("TASK_ID");
    const lower = section.toLowerCase();
    expect(lower).toContain("date");
    expect(section).toContain("#");
  });

  it("commits with a fix:/docs: prefix per the target repo's own convention", () => {
    const section = extractSuppressionSubStep(content);
    expect(section).toContain("fix:");
    expect(section).toContain("docs:");
  });

  it("pushes and opens a PR", () => {
    const section = extractSuppressionSubStep(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("git push");
    const hasPrOpen =
      section.includes("gh pr create") || lower.includes("open a pr");
    expect(hasPrOpen).toBe(true);
  });
});

describe("hitl.md — suppression is additive, not required (GLB-2.2)", () => {
  it("declining suppression still proceeds to mark the task done as normal", () => {
    const section = extractSuppressionSubStep(content);
    const lower = section.toLowerCase();
    const hasDeclineLanguage =
      lower.includes("decline") || lower.includes("still deciding");
    expect(hasDeclineLanguage).toBe(true);
    expect(lower).toContain("skip");
    expect(section).toContain("Step 6");
  });

  it("does not remove or restructure the existing mark-done PATCH/print logic in Step 6", () => {
    const step6Section = extractStep6Section(content);
    expect(step6Section).toContain('\\"status\\": \\"done\\"');
    expect(step6Section).toContain("HITL TASK COMPLETE");
  });
});

describe("hitl.md — clear hitl flag when marking done (HSR-2.1 AC1)", () => {
  it("Step 6c PATCHes hitl:false alongside status:done in the code block", () => {
    const section = extractMarkTaskDoneSubStep(content);
    // Check that both status:done and hitl:false appear in the section
    expect(section).toContain("hitl");
    expect(section).toContain("false");
    expect(section).toContain("status");
    expect(section).toContain("done");
    // Both should appear in the code block
    const codeBlock = section.match(/```bash[\s\S]*?```/);
    expect(codeBlock).not.toBeNull();
    const code = codeBlock?.[0] ?? "";
    expect(code).toContain("hitl");
    expect(code).toContain("status");
  });

  it("Step 6c includes hitl:false in multiple branches (with and without OUTCOME_NOTE)", () => {
    const section = extractMarkTaskDoneSubStep(content);
    // Count occurrences of hitl to ensure both branches are covered
    const hitlCount = (section.match(/hitl/g) || []).length;
    expect(hitlCount).toBeGreaterThanOrEqual(2);
  });
});

describe("hitl.md — guard against silent PR in HITL session (HSR-2.1 AC2)", () => {
  it("Step 6 documents a guard: if a PR is set, warn the human instead of marking done", () => {
    const section = extractStep6Section(content);
    const lower = section.toLowerCase();
    // Should check for PR existence
    const hasPrCheck =
      lower.includes("task_pr") ||
      lower.includes("task pr") ||
      lower.includes("resulted") ||
      lower.includes("pr was created");
    expect(hasPrCheck).toBe(true);
    // Should warn the human
    expect(lower).toContain("warn");
  });

  it("Step 6 clarifies that when a PR exists, only hitl:false is cleared, status is left unchanged", () => {
    const section = extractStep6Section(content);
    const lower = section.toLowerCase();
    // When PR exists, should mention not marking status done
    const hasStatusGuard =
      lower.includes("do not mark") ||
      lower.includes("skip") ||
      lower.includes("leave") ||
      lower.includes("leave status");
    expect(hasStatusGuard).toBe(true);
    // Should mention only clearing hitl
    expect(lower).toContain("hitl");
    expect(lower).toContain("false");
  });

  it("Step 6 explains that leaving status unchanged allows the task to re-enter normal candidacy for review/patch/merge", () => {
    const section = extractStep6Section(content);
    const lower = section.toLowerCase();
    // Should explain that PR flows through the normal lifecycle
    const hasNormalFlow =
      lower.includes("review") ||
      lower.includes("normal") ||
      lower.includes("candidacy") ||
      lower.includes("merge") ||
      lower.includes("lifecycle");
    expect(hasNormalFlow).toBe(true);
  });
});

describe("hitl.md — concise task context, ask last (CSM-2.4)", () => {
  const step4 = () =>
    content.slice(
      content.indexOf("## Step 4: Display Task Header"),
      content.indexOf("## Step 5: Assist with Execution"),
    );

  it("prints a condensed headline instead of the full task dump", () => {
    const s = step4();
    expect(s).toContain("condensed header");
    expect(s).toContain("never the full task dump");
    expect(s).not.toContain("## Acceptance Criteria");
    expect(s).not.toContain("{TASK_DESC or");
  });

  it("condenses Human steps into a short numbered list", () => {
    const s = step4();
    expect(s).toContain("Essential Steps");
    expect(s).toContain("at most ~5 essential steps");
  });

  it("links for detail and ends with the ask/next action last", () => {
    const s = step4();
    expect(s).toContain("Details: {link}");
    expect(s).toContain("as the **last line**");
    expect(s.indexOf("Details: {link}")).toBeLessThan(
      s.indexOf("Ready for step 1?"),
    );
  });
});

describe("hitl.md — shipwright label on gitleaks suppression PR", () => {
  it("upserts the label before gh pr create and passes --label shipwright", () => {
    const labelIdx = content.indexOf("gh label create shipwright");
    const prIdx = content.indexOf("gh pr create");
    expect(labelIdx).toBeGreaterThan(-1);
    expect(prIdx).toBeGreaterThan(labelIdx);
    expect(content).toContain("--force");
    expect(content).toContain("4F8EF7");
    expect(content).toContain("Opened by a Shipwright agent");
    expect(content).toContain("--label shipwright");
  });
});
