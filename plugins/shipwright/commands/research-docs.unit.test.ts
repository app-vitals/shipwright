import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const RESEARCH_DOCS_MD_PATH = join(import.meta.dir, "research-docs.md");

let content: string;

beforeAll(() => {
  content = readFileSync(RESEARCH_DOCS_MD_PATH, "utf-8");
});

describe("research-docs.md — auto mode detection", () => {
  it("detects --auto flag in $ARGUMENTS to trigger auto mode", () => {
    expect(content).toContain("--auto");
    expect(content).toContain("$ARGUMENTS");
  });

  it("branches on --auto: auto flow vs interactive flow", () => {
    const hasAutoCheck =
      content.includes("contains") ||
      content.includes("includes") ||
      content.includes("--auto");
    const hasInteractiveMode = content.toLowerCase().includes("interactive");
    expect(hasAutoCheck).toBe(true);
    expect(hasInteractiveMode).toBe(true);
  });
});

describe("research-docs.md — auto mode last-synced point from run history", () => {
  function stepSection(from: string, to: string): string {
    const i = content.indexOf(from);
    const j = content.indexOf(to, i);
    expect(i).toBeGreaterThan(-1);
    expect(j).toBeGreaterThan(i);
    return content.slice(i, j);
  }

  it("Step A1 reads the last ok run via cron-run-recorder prior", () => {
    const a1 = stepSection("### Step A1:", "### Step A2:");
    expect(a1).toContain("cron-run-recorder.ts prior");
    expect(a1).toContain("--cron docs-freshness");
    expect(a1).toContain("--repo {org/repo}");
    expect(a1).toContain("--legacy-shape docs-last-synced");
    expect(a1).toContain("cron-runs/latest?cronId=docs-freshness");
    expect(a1).toContain("latest.commitSha");
  });

  it("treats no prior run and no legacy file as full audit scope", () => {
    const a1 = stepSection("### Step A1:", "### Step A2:");
    expect(a1).toContain("first run");
    expect(a1).toContain("full audit scope");
  });

  it("mentions state/docs-last-synced.json only in the one-time import step", () => {
    const occurrences = content.split("state/docs-last-synced.json").length - 1;
    expect(occurrences).toBeGreaterThan(0);
    const a1 = stepSection("### Step A1:", "### Step A2:");
    expect(a1.split("state/docs-last-synced.json").length - 1).toBe(
      occurrences,
    );
    expect(a1.toLowerCase()).toContain("one-time import");
    expect(a1).toContain("deleted");
  });

  it("no longer writes a sync anchor file", () => {
    expect(content).not.toContain("Write Sync Anchor");
    expect(content).not.toContain('"timestamp"');
  });
});

describe("research-docs.md — Step A8 records the run through the shared recorder", () => {
  function a8(): string {
    const i = content.indexOf("### Step A8: Record the Run");
    expect(i).toBeGreaterThan(-1);
    return content.slice(i, content.indexOf("### Step A9:", i));
  }

  it("calls cron-run-recorder record with cron, repo, commit and result file", () => {
    const s = a8();
    expect(s).toContain("cron-run-recorder.ts record");
    expect(s).toContain("--cron docs-freshness");
    expect(s).toContain("--repo {org/repo}");
    expect(s).toContain("--commit");
    expect(s).toContain("--result");
  });

  it("documents the result file shape and all three outcomes", () => {
    const s = a8();
    expect(s).toContain("machineState");
    expect(s).toContain("findings");
    for (const o of ['"ok"', '"no_op"', '"failed"']) expect(s).toContain(o);
  });

  it("records every run including a failed outcome on any step error", () => {
    const s = a8();
    expect(s.toLowerCase()).toContain("every run");
    expect(s).toContain('outcome: "failed"');
    expect(s.toLowerCase()).toContain("any step");
  });

  it("metrics carry routed counts and are finite numbers", () => {
    const s = a8();
    for (const m of ["auto", "review", "plan", "docsUpdated"]) {
      expect(s).toContain(m);
    }
    expect(s.toLowerCase()).toContain("finite");
  });

  it("no longer talks about a sync anchor", () => {
    expect(content.toLowerCase()).not.toContain("sync anchor");
  });
});

describe("research-docs.md — three-way finding routing", () => {
  function routing(): string {
    const i = content.indexOf("### Finding routing (auto / review / plan)");
    expect(i).toBeGreaterThan(-1);
    return content.slice(i, content.indexOf("### Step A6:", i));
  }

  it("documents auto, review and plan routes per docs/task-store.md", () => {
    const s = routing();
    expect(s).toContain("docs/task-store.md");
    expect(s).toContain("**auto**");
    expect(s).toContain("**review**");
    expect(s).toContain("**plan**");
    expect(s).toContain('kind: "dev"');
    expect(s).toContain('status: "blocked"');
    expect(s).toContain('blockedReason: "needs-review:');
    expect(s).toContain('kind: "prd"');
    expect(s).toContain("hitl: false");
  });

  it("documents docs-freshness routing criteria", () => {
    const s = routing().toLowerCase();
    expect(s).toContain("pointer-conversion");
    expect(s).toContain("judgment");
    expect(s).toContain("multi-doc");
  });

  it("never emits a hitl: true dev task", () => {
    expect(content).toContain("no `hitl: true` dev task is emitted");
    const auto = content.slice(
      content.indexOf("## Auto Mode"),
      content.indexOf("## Interactive Mode"),
    );
    for (const line of auto.split("\n")) {
      if (line.includes("hitl: true")) {
        expect(line).toMatch(/prd|plan|never|no `hitl/i);
      }
    }
  });

  it("A5.5 and A7 reference the routes and keep the branch requirement", () => {
    const a55 = content.slice(
      content.indexOf("### Step A5.5:"),
      content.indexOf("### Step A6:"),
    );
    const a7 = content.slice(
      content.indexOf("### Step A7:"),
      content.indexOf("### Step A7.5:"),
    );
    expect(a55).toContain("needs-review:");
    expect(a7).toContain("Finding routing");
    expect(a7).toContain("branch");
  });
});

describe("research-docs.md — docs PR only on material change via shared checker", () => {
  it("Step A7.5 uses check-patrol-docs.ts and skips the PR when nothing is material", () => {
    const i = content.indexOf("### Step A7.5:");
    const s = content.slice(i, content.indexOf("### Step A8:", i));
    expect(s).toContain("check-patrol-docs.ts");
    expect(s).toContain("materiallyChanged");
    expect(s.toLowerCase()).toContain("no doc is materially changed");
  });
});

describe("research-docs.md — system-cron description template", () => {
  it("is one task per repo: scan then queue, with --repo {repo}", () => {
    expect(content).toContain("scan then queue");
    expect(content).toContain("--repo {repo}");
  });
});

describe("research-docs.md — auto mode scoping", () => {
  it("uses git diff against anchor SHA to find changed source files", () => {
    const hasGitDiff =
      content.includes("git diff") || content.includes("git-diff");
    expect(hasGitDiff).toBe(true);
  });

  it("filters docs to only those referencing changed files", () => {
    const hasFiltering =
      content.includes("filter") ||
      content.includes("candidate") ||
      content.includes("overlap") ||
      content.includes("grep");
    expect(hasFiltering).toBe(true);
  });
});

describe("research-docs.md — auto mode doc updates", () => {
  it("updates stale docs via doc-refresh-recipe.md Part 2 without user confirmation", () => {
    expect(content).toContain("doc-refresh-recipe.md");
    const hasPartTwo = content.includes("Part 2") || content.includes("part 2");
    expect(hasPartTwo).toBe(true);
  });

  it("updates CLAUDE.md Reference entries automatically in auto mode", () => {
    const claudeMdIdx = content.indexOf("CLAUDE.md");
    expect(claudeMdIdx).toBeGreaterThan(-1);
    // CLAUDE.md appears in both auto and interactive steps
    const hasCLAUDEmdMultiple = content.split("CLAUDE.md").length > 2;
    expect(hasCLAUDEmdMultiple).toBe(true);
  });
});

describe("research-docs.md — auto mode follow-on tasks", () => {
  it("creates follow-on tasks for missing docs via task store bulk API", () => {
    expect(content).not.toContain("task_store.ts");
    const hasBulkInsert =
      content.includes("/tasks/bulk") &&
      content.includes("SHIPWRIGHT_TASK_STORE_URL");
    expect(hasBulkInsert).toBe(true);
  });

  it("does NOT generate docs for missing modules in auto mode", () => {
    // Missing docs should produce tasks, not generated files
    const hasMissingTasksOut =
      (content.includes("missing") || content.includes("Missing")) &&
      (content.includes("task") || content.includes("append"));
    expect(hasMissingTasksOut).toBe(true);
  });
});

describe("research-docs.md — auto mode no prompts", () => {
  it("auto mode prints a non-interactive summary (no Proceed? gates)", () => {
    // The "Proceed?" gate must ONLY appear in the interactive section
    const interactiveIdx = content.toLowerCase().indexOf("interactive mode");
    const proceedIdx = content.indexOf("Proceed?");
    // If "Proceed?" exists, it must come after the Interactive Mode heading
    if (proceedIdx >= 0 && interactiveIdx >= 0) {
      expect(proceedIdx).toBeGreaterThan(interactiveIdx);
    }
  });

  it("auto mode ends with a non-interactive summary section", () => {
    const hasSummary =
      content.includes("Summary") ||
      content.includes("summary") ||
      content.includes("DONE") ||
      content.includes("Auto run complete");
    expect(hasSummary).toBe(true);
  });
});

describe("research-docs.md — auto mode per-repo iteration", () => {
  it("requires --repo and has no precheck, resolver or repos/ scan fallback", () => {
    expect(content).toContain("`--repo org/repo` is required");
    expect(content).not.toContain("check-docs-freshness.ts");
    expect(content).not.toContain("resolveRepoDirs");
    expect(content).not.toContain("resolveScopedRepos");
    expect(content).not.toContain("for dir in repos/*/");
  });

  it("prints a usage message and stops when --repo is missing", () => {
    expect(content).toContain(
      "Usage: /shipwright:research-docs --auto --repo org/repo",
    );
  });

  it("documents cd-ing into repos/{dirname} to scope Steps A1-A8 per repo", () => {
    const hasCdStep =
      content.includes("cd") && content.includes("repos/{dirname}");
    expect(hasCdStep).toBe(true);
    expect(content).toContain("Steps A1-A8");
  });

  it("documents skipping a repo with no docs/ directory cleanly (no anchor read/write)", () => {
    const hasSkipLanguage =
      content.includes("skipped cleanly") ||
      content.includes("is skipped cleanly") ||
      content.includes("skip cleanly");
    expect(hasSkipLanguage).toBe(true);
    expect(content).toContain("do not create `docs/`");
  });

  it("documents each repo's run being recorded independently", () => {
    expect(content).toContain("independently");
  });

  it("Step A9 aggregates a per-repo summary across all processed repos", () => {
    const stepA9Idx = content.indexOf("### Step A9");
    expect(stepA9Idx).toBeGreaterThan(-1);
    const stepA9Section = content.slice(stepA9Idx, stepA9Idx + 1500);
    expect(stepA9Section).toContain("Repos processed");
    expect(stepA9Section.toLowerCase()).toContain("aggregat");
  });
});

describe("research-docs.md — interactive mode preservation", () => {
  it("interactive flow still has Wait for user confirmation gate", () => {
    const hasGate =
      content.includes("Wait for user confirmation") ||
      content.includes("Proceed?");
    expect(hasGate).toBe(true);
  });

  it("interactive flow still has all 8 original steps", () => {
    // Check that the original steps are still present
    expect(content).toContain("Step 1");
    expect(content).toContain("Step 2");
    expect(content).toContain("Step 3");
    expect(content).toContain("Step 4");
    expect(content).toContain("Step 5");
    expect(content).toContain("Step 6");
    expect(content).toContain("Step 7");
    expect(content).toContain("Step 8");
  });

  it("interactive flow still audits the full project when no $ARGUMENTS", () => {
    expect(content).toContain("audit the entire project");
  });
});

describe("research-docs.md — cross-cutting concerns checklist", () => {
  const CONCERN_CATEGORIES = [
    "business-domain/state-model",
    "authorization/access-control",
    "error-handling conventions",
    "sensitive-data handling",
    "secrets/credential rotation",
    "logging/tracing/observability wiring",
    "internal/third-party service dependencies",
  ];

  it("names all seven cross-cutting concern categories", () => {
    for (const category of CONCERN_CATEGORIES) {
      expect(content).toContain(category);
    }
  });

  it("requires verifying a concern is materially present before proposing it", () => {
    expect(content.toLowerCase()).toContain("materially present");
    // Must describe checking real content, not a blind checklist dump
    const hasRealContentLanguage =
      content.includes("authz middleware") ||
      content.includes("error class hierarchy") ||
      content.includes("logging SDK init");
    expect(hasRealContentLanguage).toBe(true);
  });

  it("skips a concern category with no real content instead of proposing it blindly", () => {
    const hasSkipLanguage =
      content.includes("never propose a category with no real content") ||
      content.includes("no real content to write") ||
      content.includes("not proposed") ||
      content.includes("do not propose");
    expect(hasSkipLanguage).toBe(true);
  });

  it("adds a CONCERNS: block to the DOCS AUDIT template, distinct from MISSING:", () => {
    const auditIdx = content.indexOf("DOCS AUDIT");
    expect(auditIdx).toBeGreaterThan(-1);
    const proceedIdx = content.indexOf("Proceed?", auditIdx);
    expect(proceedIdx).toBeGreaterThan(auditIdx);
    const auditSection = content.slice(auditIdx, proceedIdx);
    expect(auditSection).toContain("MISSING:");
    expect(auditSection).toContain("CONCERNS:");
    // CONCERNS: must be a distinct block, not a rename/merge of MISSING:
    expect(auditSection.indexOf("MISSING:")).not.toBe(
      auditSection.indexOf("CONCERNS:"),
    );
    // Both blocks flow into the same Proceed? gate
    expect(auditSection.indexOf("CONCERNS:")).toBeLessThan(proceedIdx);
  });

  it("Step A7 unions a verified concern into the same missing-docs task payload, titled 'Document {concern} conventions'", () => {
    const stepA7Idx = content.indexOf("### Step A7");
    expect(stepA7Idx).toBeGreaterThan(-1);
    const nextStepIdx = content.indexOf("### Step A8");
    expect(nextStepIdx).toBeGreaterThan(stepA7Idx);
    const stepA7Section = content.slice(stepA7Idx, nextStepIdx);
    expect(stepA7Section).toContain("Document {concern} conventions");
    expect(stepA7Section).toContain("docs-freshness-cron");
    const hasUnionLanguage =
      stepA7Section.includes("union") || stepA7Section.includes("unioned");
    expect(hasUnionLanguage).toBe(true);
    // Scoped to CHANGED_FILES, same as A7's existing structural check
    expect(stepA7Section).toContain("CHANGED_FILES");
  });
});

describe("research-docs.md — quality pass", () => {
  it("Step 6.5 exists between Step 6 and Step 7 and documents canonical-source duplication (6.5a)", () => {
    const step6_5Idx = content.indexOf("## Step 6.5: Quality Pass");
    expect(step6_5Idx).toBeGreaterThan(-1);
    const step6Idx = content.indexOf("## Step 6: Update Stale Docs");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    expect(step6Idx).toBeGreaterThan(-1);
    expect(step7Idx).toBeGreaterThan(-1);
    expect(step6_5Idx).toBeGreaterThan(step6Idx);
    expect(step6_5Idx).toBeLessThan(step7Idx);

    const section = content.slice(step6_5Idx, step7Idx);
    expect(section).toContain("6.5a");
    expect(section.toLowerCase()).toContain("canonical");
    expect(section.toLowerCase()).toContain("pointer");
  });

  it("Step 6.5b documents literal/prose mismatch flagged with the specific line", () => {
    const step6_5Idx = content.indexOf("## Step 6.5: Quality Pass");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_5Idx, step7Idx);
    expect(section).toContain("6.5b");
    expect(section.toLowerCase()).toContain("literal");
    expect(section.toLowerCase()).toContain("prose");
    expect(section.toLowerCase()).toContain("mismatch");
    expect(section.toLowerCase()).toContain("line");
  });

  it("Step 6.5c documents mechanism-honesty check flagged as low-confidence", () => {
    const step6_5Idx = content.indexOf("## Step 6.5: Quality Pass");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_5Idx, step7Idx);
    expect(section).toContain("6.5c");
    expect(section.toLowerCase()).toContain("mechanism");
    expect(section.toLowerCase()).toContain("low-confidence");
  });

  it("interactive quality pass gates on user confirmation — never automatic rewrites", () => {
    const step6_5Idx = content.indexOf("## Step 6.5: Quality Pass");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_5Idx, step7Idx);
    const hasNeverAutomaticLanguage =
      section.toLowerCase().includes("never automatic") ||
      section.toLowerCase().includes("proposal");
    expect(hasNeverAutomaticLanguage).toBe(true);
    expect(section).toContain("Proceed?");
  });

  it("Step 6.5 only runs against docs drafted in Step 5 or updated in Step 6, not untouched docs", () => {
    const step6_5Idx = content.indexOf("## Step 6.5: Quality Pass");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_5Idx, step7Idx);
    expect(section).toContain("Step 5");
    expect(section).toContain("Step 6");
    expect(section.toLowerCase()).toContain("untouched");
  });

  it("Step A5.5 exists immediately after Step A5 and before Step A6", () => {
    const stepA5Idx = content.indexOf("### Step A5: Update Stale Docs");
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    expect(stepA5Idx).toBeGreaterThan(-1);
    expect(stepA5_5Idx).toBeGreaterThan(-1);
    expect(stepA6Idx).toBeGreaterThan(-1);
    expect(stepA5_5Idx).toBeGreaterThan(stepA5Idx);
    expect(stepA5_5Idx).toBeLessThan(stepA6Idx);
  });

  it("Step A5.5 files task-store tasks per hit (not edits) via the existing /tasks/bulk mechanism", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    expect(section).toContain("/tasks/bulk");
    expect(section.toLowerCase()).toContain("session");
    expect(section).toContain("docs-freshness-cron");
    expect(section.toLowerCase()).toContain("never an auto-edit");

    // Must reuse the same endpoint Step A7 documents — not invent a new one
    const stepA7Idx = content.indexOf("### Step A7: Task Out Missing Docs");
    const stepA7End = content.indexOf("### Step A8: Record the Run");
    const stepA7Section = content.slice(stepA7Idx, stepA7End);
    expect(stepA7Section).toContain("/tasks/bulk");

    // No second/different bulk-like endpoint introduced
    const bulkEndpointMatches = content.match(/\/tasks\/[a-zA-Z-]+/g) ?? [];
    const uniqueBulkEndpoints = new Set(
      bulkEndpointMatches.filter((m) => m.includes("bulk")),
    );
    expect(uniqueBulkEndpoints.size).toBe(1);
    expect(uniqueBulkEndpoints.has("/tasks/bulk")).toBe(true);
  });

  it("Step A5.5 documents the three quality-flag task titles", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    expect(section).toContain("canonical-source duplication");
    expect(section).toContain("literal/prose mismatch");
    expect(section).toContain("convention missing named mechanism");
    expect(section).toContain('layer: "CLI"');
    expect(section).toContain('session: "docs-freshness-cron"');
  });

  it("Step A9's summary template includes a Quality flags tasked line", () => {
    const stepA9Idx = content.indexOf("### Step A9");
    expect(stepA9Idx).toBeGreaterThan(-1);
    const stepA9Section = content.slice(stepA9Idx, stepA9Idx + 2000);
    expect(stepA9Section).toContain("Quality flags tasked");
  });
});

describe("research-docs.md — size governance", () => {
  it("Step 6.6 exists between Step 6.5 and Step 7", () => {
    const step6_5Idx = content.indexOf("## Step 6.5: Quality Pass");
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    expect(step6_5Idx).toBeGreaterThan(-1);
    expect(step6_6Idx).toBeGreaterThan(-1);
    expect(step7Idx).toBeGreaterThan(-1);
    expect(step6_6Idx).toBeGreaterThan(step6_5Idx);
    expect(step6_6Idx).toBeLessThan(step7Idx);
  });

  it("Step 6.6 runs against docs updated in Step 6, after Step 6.5's edits are applied", () => {
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_6Idx, step7Idx);
    expect(section).toContain("Step 6");
    expect(section).toContain("Step 6.5");
  });

  it("Step 6.6 defines concrete soft (150) and hard (200) line thresholds", () => {
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_6Idx, step7Idx);
    expect(section).toContain("150");
    expect(section).toContain("200");
  });

  it("Step 6.6 documents the under-threshold case as a no-op — behaves as today", () => {
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_6Idx, step7Idx);
    const hasNoOpLanguage =
      section.toLowerCase().includes("no-op") ||
      section.toLowerCase().includes("no action") ||
      section.toLowerCase().includes("behaves as before") ||
      section.toLowerCase().includes("behaves exactly as before");
    expect(hasNoOpLanguage).toBe(true);
  });

  it("Step 6.6 documents the over-threshold split proposal — never automatic, gated on confirmation", () => {
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_6Idx, step7Idx);
    expect(section.toLowerCase()).toContain("split");
    expect(section.toLowerCase()).toContain("sub-topic");
    expect(section.toLowerCase()).toContain("never automatic");
    expect(section).toContain("Proceed?");
    expect(section.toLowerCase()).toContain("wait for confirmation");
  });

  it("Step 6.6 reuses Step 4's detected naming pattern for the new sub-topic doc filename", () => {
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_6Idx, step7Idx);
    expect(section).toContain("Step 4");
  });

  it("Step 6.6 has a three-branch decision tree gating split vs. spec-pointer conversion", () => {
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_6Idx, step7Idx);

    expect(section.toLowerCase()).toContain("pointer-conversion");
    expect(section.toLowerCase()).toContain("openapi");
    expect(section.toLowerCase()).toContain("adequate descriptions");
    expect(section.toLowerCase()).toContain("isn't enriched");
    expect(section.toLowerCase()).toContain("no spec exists");
  });

  it("Step 6.6 has an explicit scope note excluding plugins/shipwright/ skills and commands", () => {
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_6Idx, step7Idx);

    expect(section).toContain("docs/*.md");
    expect(section).toContain("plugins/shipwright/");
  });

  it("Step 6.6's worked example for the pointer-conversion branch reflects the DOA-4 pattern", () => {
    const step6_6Idx = content.indexOf("## Step 6.6: Size Governance");
    const step7Idx = content.indexOf("## Step 7: Update CLAUDE.md Reference");
    const section = content.slice(step6_6Idx, step7Idx);

    expect(section).toContain("DOA-4");
    expect(section).toContain("docs/agent-api.md");
    expect(section).toContain("admin/openapi.json");
  });

  it("Step A5.5 also checks resulting line count against Step 6.6's hard threshold", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    expect(section.toLowerCase()).toContain("line count");
    const referencesStep6_6 =
      section.includes("Step 6.6") || section.includes("Size Governance");
    expect(referencesStep6_6).toBe(true);
  });

  it("Step A5.5 files a Split proposal task via /tasks/bulk, never creates a file", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    expect(section).toContain("Split {doc} — exceeds");
    expect(section).toContain("/tasks/bulk");
    expect(section).toContain('layer: "CLI"');
    expect(section).toContain('session: "docs-freshness-cron"');

    // Still exactly one distinct bulk-like endpoint in the whole file
    const bulkEndpointMatches = content.match(/\/tasks\/[a-zA-Z-]+/g) ?? [];
    const uniqueBulkEndpoints = new Set(
      bulkEndpointMatches.filter((m) => m.includes("bulk")),
    );
    expect(uniqueBulkEndpoints.size).toBe(1);
    expect(uniqueBulkEndpoints.has("/tasks/bulk")).toBe(true);
  });

  it("Step A5.5 applies Step 6.6's three-branch decision tree instead of unconditionally filing a Split task", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    // Branch 1 — spec-backed + enriched → pointer-conversion task, not a split
    expect(section.toLowerCase()).toContain("pointer-conversion");
    expect(section.toLowerCase()).toContain("adequate descriptions");
    expect(section).toContain("Convert {doc} to a pointer to {spec} — exceeds");
    expect(section).toContain("DOA-4");

    // Branch 2 — spec-backed but unenriched → split task + enrichment prerequisite
    expect(section.toLowerCase()).toContain("isn't enriched");
    expect(section.toLowerCase()).toContain("prerequisite");

    // Branch 3 — no spec → split task unchanged
    expect(section.toLowerCase()).toContain("no spec exists");

    // The split task is explicitly scoped to branches 2 and 3, not unconditional
    const splitTitleIdx = section.indexOf("Split {doc} — exceeds");
    expect(splitTitleIdx).toBeGreaterThan(-1);
    expect(section).toContain("branches 2 and 3");

    // Pointer-conversion branch is presented before the split fallback
    const pointerTitleIdx = section.indexOf(
      "Convert {doc} to a pointer to {spec} — exceeds",
    );
    expect(pointerTitleIdx).toBeLessThan(splitTitleIdx);

    // Still no auto-edit: auto mode files a task in every branch
    expect(section.toLowerCase()).toContain("never creates a split file");
  });

  it("Step A5.5's pointer-conversion task payload carries the same required fields as the split task", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    const pointerTitleIdx = section.indexOf(
      "Convert {doc} to a pointer to {spec} — exceeds",
    );
    const splitTitleIdx = section.indexOf("Split {doc} — exceeds");
    expect(pointerTitleIdx).toBeGreaterThan(-1);
    const pointerSlice = section.slice(pointerTitleIdx, splitTitleIdx);

    expect(pointerSlice).toContain('layer: "CLI"');
    expect(pointerSlice).toContain('session: "docs-freshness-cron"');
    expect(pointerSlice).toContain("branch:");
    expect(pointerSlice).toContain("docs/{doc-slug}-{YYYYMMDD}");
  });

  it("Step A5.5 inherits Step 6.6's docs/*.md scope rule excluding plugins/shipwright/", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    expect(section).toContain("docs/*.md");
    expect(section).toContain("plugins/shipwright/");
  });

  it("Step A9's summary template includes a Split proposals tasked line, after Quality flags tasked", () => {
    const stepA9Idx = content.indexOf("### Step A9");
    expect(stepA9Idx).toBeGreaterThan(-1);
    const stepA9Section = content.slice(stepA9Idx, stepA9Idx + 2000);
    expect(stepA9Section).toContain("Split proposals tasked");

    const qualityIdx = stepA9Section.indexOf("Quality flags tasked");
    const splitIdx = stepA9Section.indexOf("Split proposals tasked");
    expect(qualityIdx).toBeGreaterThan(-1);
    expect(splitIdx).toBeGreaterThan(qualityIdx);
  });
});

describe("research-docs.md — branch field on auto-mode bulk task payloads", () => {
  it("Step A5.5's quality-pass task payload computes a docs/{doc-slug}-{YYYYMMDD} branch", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    expect(stepA5_5Idx).toBeGreaterThan(-1);
    expect(stepA6Idx).toBeGreaterThan(stepA5_5Idx);
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    // Must appear before the split-proposal task block so it covers the
    // quality-pass hit payload specifically, not just anywhere in A5.5.
    const splitTitleIdx = section.indexOf("Split {doc} — exceeds");
    expect(splitTitleIdx).toBeGreaterThan(-1);
    const qualityPassSlice = section.slice(0, splitTitleIdx);

    expect(qualityPassSlice).toContain("branch:");
    expect(qualityPassSlice).toContain("docs/{doc-slug}-{YYYYMMDD}");
    expect(qualityPassSlice.toLowerCase()).toContain("kebab");
    expect(qualityPassSlice).toContain("UTC");
  });

  it("Step A5.5's split-proposal task payload computes a docs/{doc-slug}-{YYYYMMDD} branch", () => {
    const stepA5_5Idx = content.indexOf(
      "### Step A5.5: Auto Mode Quality Pass",
    );
    const stepA6Idx = content.indexOf(
      "### Step A6: Update CLAUDE.md References",
    );
    const section = content.slice(stepA5_5Idx, stepA6Idx);

    const splitTitleIdx = section.indexOf("Split {doc} — exceeds");
    expect(splitTitleIdx).toBeGreaterThan(-1);
    const splitSlice = section.slice(splitTitleIdx);

    expect(splitSlice).toContain("branch:");
    expect(splitSlice).toContain("docs/{doc-slug}-{YYYYMMDD}");
  });

  it("Step A7's missing-doc-module task payload computes a docs/{module-slug}-{YYYYMMDD} branch", () => {
    const stepA7Idx = content.indexOf("### Step A7: Task Out Missing Docs");
    const stepA8Idx = content.indexOf("### Step A8: Record the Run");
    expect(stepA7Idx).toBeGreaterThan(-1);
    expect(stepA8Idx).toBeGreaterThan(stepA7Idx);
    const section = content.slice(stepA7Idx, stepA8Idx);

    const concernTitleIdx = section.indexOf("Document {concern} conventions");
    expect(concernTitleIdx).toBeGreaterThan(-1);
    const moduleSlice = section.slice(0, concernTitleIdx);

    expect(moduleSlice).toContain("branch:");
    expect(moduleSlice).toContain("docs/{module-slug}-{YYYYMMDD}");
    expect(moduleSlice.toLowerCase()).toContain("kebab");

    // A worked example must disambiguate slash-containing input: `/` collapses
    // to `-` so the branch stays a single segment, not a nested git ref.
    expect(moduleSlice).toContain("api/billing` → `api-billing");
  });

  it("Step A7's concern-based task payload computes a docs/{concern-slug}-{YYYYMMDD} branch", () => {
    const stepA7Idx = content.indexOf("### Step A7: Task Out Missing Docs");
    const stepA8Idx = content.indexOf("### Step A8: Record the Run");
    const section = content.slice(stepA7Idx, stepA8Idx);

    const concernTitleIdx = section.indexOf("Document {concern} conventions");
    expect(concernTitleIdx).toBeGreaterThan(-1);
    const concernSlice = section.slice(concernTitleIdx);

    expect(concernSlice).toContain("branch:");
    expect(concernSlice).toContain("docs/{concern-slug}-{YYYYMMDD}");

    // Five of Step 3a's seven concern categories contain `/` (and two of those
    // also contain a space), so the slug rule needs a worked example proving
    // both collapse to `-` rather than producing a nested `docs/a/b-DATE` ref.
    expect(concernSlice).toContain(
      "authorization/access-control` → `authorization-access-control",
    );
    expect(concernSlice).toContain(
      "secrets/credential rotation` → `secrets-credential-rotation",
    );
  });

  it("does not change staleness detection, candidate scoping, or task titles — additive field only", () => {
    // Task titles from before this change must remain byte-identical.
    expect(content).toContain(
      'title: "Review {doc} for canonical-source duplication"',
    );
    expect(content).toContain(
      'title: "Review {doc} for literal/prose mismatch"',
    );
    expect(content).toContain(
      'title: "Review {doc} for convention missing named mechanism"',
    );
    expect(content).toContain("Split {doc} — exceeds {N} lines");
    expect(content).toContain('title: "Document {module} module"');
    expect(content).toContain("Document {concern} conventions");
  });
});

describe("research-docs.md — Step A7.5 shipwright label on PR creation", () => {
  function getStepA75Section(): string {
    const stepA75Idx = content.indexOf("### Step A7.5: Commit and Open PR");
    expect(stepA75Idx).toBeGreaterThan(-1);
    const stepA8Idx = content.indexOf("### Step A8:", stepA75Idx);
    expect(stepA8Idx).toBeGreaterThan(stepA75Idx);
    return content.slice(stepA75Idx, stepA8Idx);
  }

  it("includes a gh label create shipwright line with --force flag before the gh pr create invocation", () => {
    const section = getStepA75Section();
    expect(section).toContain("gh label create shipwright");
    expect(section).toContain("--force");
    const labelCreateIdx = section.indexOf("gh label create shipwright");
    const prCreateIdx = section.indexOf("gh pr create");
    expect(labelCreateIdx).toBeGreaterThan(-1);
    expect(prCreateIdx).toBeGreaterThan(-1);
    expect(labelCreateIdx).toBeLessThan(prCreateIdx);
  });

  it("includes --label shipwright in the gh pr create invocation", () => {
    const section = getStepA75Section();
    expect(section).toContain("--label shipwright");
  });

  it("labels the PR with the literal cron:docs-freshness cron label, upserted with --force before gh pr create", () => {
    const c = getStepA75Section();
    expect(c).toContain("gh label create cron:docs-freshness");
    expect(c).toContain("8B5CF6");
    expect(c).toContain("--label cron:docs-freshness");
    expect(c).not.toContain("cron:<id>");
    expect(c.indexOf("gh label create cron:docs-freshness")).toBeLessThan(
      c.indexOf("gh pr create"),
    );
  });

  it("includes the label description in gh label create", () => {
    const section = getStepA75Section();
    expect(section).toContain("Opened by a Shipwright agent");
  });

  it("includes the label color in gh label create", () => {
    const section = getStepA75Section();
    expect(section).toContain("4F8EF7");
  });

  it("documents the --force idempotency rationale", () => {
    const section = getStepA75Section();
    expect(section.toLowerCase()).toContain("idempotent");
    expect(section.toLowerCase()).toContain("--force");
  });

  it("explains that the step skips cleanly if there's nothing to commit", () => {
    const section = getStepA75Section();
    const hasSkipLanguage =
      section.includes("Skip cleanly") ||
      section.includes("skip cleanly") ||
      section.includes("no changes") ||
      section.includes("nothing to commit");
    expect(hasSkipLanguage).toBe(true);
  });

  it("mentions creating a dedicated branch for the doc commit", () => {
    const section = getStepA75Section();
    const hasBranchLanguage =
      section.includes("docs/auto-refresh") ||
      section.includes("docs/{") ||
      section.includes("dedicated branch");
    expect(hasBranchLanguage).toBe(true);
  });
});
