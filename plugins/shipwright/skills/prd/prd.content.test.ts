import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PRD_MD_PATH = join(import.meta.dir, "SKILL.md");

let content: string;

beforeAll(() => {
  content = readFileSync(PRD_MD_PATH, "utf-8");
});

function extractPhase0ResolutionSection(md: string): string {
  const sectionIdx = md.indexOf(
    "### Resolve the configured prd subagent (PRM-1.2)",
  );
  const step2Idx = md.indexOf("2. **Detect toolchain**");
  expect(sectionIdx).toBeGreaterThan(-1);
  expect(step2Idx).toBeGreaterThan(sectionIdx);
  return md.slice(sectionIdx, step2Idx);
}

function extractDispatchSection(md: string): string {
  const sectionIdx = md.indexOf("## Configured Methodology Dispatch (PRM-1.2)");
  const phase5Idx = md.indexOf("## Phase 5: Summary and Next Steps");
  expect(sectionIdx).toBeGreaterThan(-1);
  expect(phase5Idx).toBeGreaterThan(sectionIdx);
  return md.slice(sectionIdx, phase5Idx);
}

describe("prd.md — Phase 0 resolves the configured prd-phase subagent (PRM-1.2)", () => {
  it("places the resolution subsection after step 1 (folder creation) and before step 2 (toolchain detection)", () => {
    const step1Idx = content.indexOf("1. **Create the planning folder**");
    const resolveIdx = content.indexOf(
      "### Resolve the configured prd subagent (PRM-1.2)",
    );
    const step2Idx = content.indexOf("2. **Detect toolchain**");
    expect(step1Idx).toBeGreaterThan(-1);
    expect(resolveIdx).toBeGreaterThan(step1Idx);
    expect(step2Idx).toBeGreaterThan(resolveIdx);
  });

  it("fetches phaseMethodology.prd from GET /agents/{id}/config, same endpoint/auth as review.md, patch.md, and plan-session.md's own phase resolutions", () => {
    const section = extractPhase0ResolutionSection(content);
    expect(section).toContain(
      'curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_API_KEY"',
    );
    expect(section).toContain(
      "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config",
    );
    expect(section).toContain(".phaseMethodology.prd");
  });

  it("PRD_SUBAGENT_TYPE defaults to empty (not a fabricated built-in name) when phaseMethodology.prd is absent or null", () => {
    const section = extractPhase0ResolutionSection(content);
    expect(section).toContain("PRD_SUBAGENT_TYPE=$(curl");
    expect(section).toContain(".phaseMethodology.prd // empty");
  });

  it("documents there is no built-in subagent_type fallback name for prd, unlike review.md's shipwright:code-reviewer", () => {
    const section = extractPhase0ResolutionSection(content);
    expect(section).toContain("no built-in `subagent_type` fallback name");
    expect(section.toLowerCase()).toContain(
      "not itself a dispatchable subagent",
    );
  });

  it("documents this lookup as fail-soft/best-effort, never a hard stop", () => {
    const section = extractPhase0ResolutionSection(content);
    const lower = section.toLowerCase();
    expect(lower).toMatch(/fail-soft/);
    expect(lower).toContain("never a hard stop");
  });

  it("states that an empty PRD_SUBAGENT_TYPE means step 2 through Phase 4 run unchanged (today's behavior)", () => {
    const section = extractPhase0ResolutionSection(content);
    expect(section.toLowerCase()).toContain("run unchanged");
    expect(section.toLowerCase()).toContain("exactly as they do today");
  });

  it("states that a non-empty PRD_SUBAGENT_TYPE still runs step 2b (repo detection) before jumping to the dispatch section", () => {
    const section = extractPhase0ResolutionSection(content);
    expect(section).toContain("step 2b");
    expect(section).toContain("Configured Methodology Dispatch (PRM-1.2)");
  });
});

describe("prd.md — no config set behaves identically to today (acceptance criterion 1)", () => {
  it("keeps the full, unmodified Phase 1 through Phase 4 built-in flow present verbatim", () => {
    expect(content).toContain("## Phase 1: Interactive Discovery");
    expect(content).toContain("## Phase 2: Research Enrichment");
    expect(content).toContain(
      "## Phase 2b: Complexity Review (PO Decision Gate)",
    );
    expect(content).toContain("## Phase 3: Draft the spec");
    expect(content).toContain("## Phase 4: User Review and Finalize");
    expect(content).toContain(
      "### Q1 — Session Name (skip if {session} is already descriptive)",
    );
    expect(content).toContain("### Q9 — Success Criteria");
  });

  it("keeps Phase 0's toolchain detection, doc reading, and research steps unchanged", () => {
    expect(content).toContain(
      "2. **Detect toolchain** by scanning the project root in this order:",
    );
    expect(content).toContain("3. **Read project documentation**");
    expect(content).toContain("4. **Research existing context**");
  });
});

describe("prd.md — Configured Methodology Dispatch section (PRM-1.2)", () => {
  it("is placed after Phase 4 and before Phase 5", () => {
    const phase4Idx = content.indexOf("## Phase 4: User Review and Finalize");
    const dispatchIdx = content.indexOf(
      "## Configured Methodology Dispatch (PRM-1.2)",
    );
    const phase5Idx = content.indexOf("## Phase 5: Summary and Next Steps");
    expect(phase4Idx).toBeGreaterThan(-1);
    expect(dispatchIdx).toBeGreaterThan(phase4Idx);
    expect(phase5Idx).toBeGreaterThan(dispatchIdx);
  });

  it("is skipped entirely when PRD_SUBAGENT_TYPE is empty", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain(
      "Skip this entire section when `PRD_SUBAGENT_TYPE` is empty",
    );
  });

  it("documents the contract-defined inputs: session folder name and live human interaction, no pre-assembled payload", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("references/methodology-contracts/prd.md");
    expect(section).toContain("PRM-1.1");
    expect(section).toContain("{session}");
    expect(section.toLowerCase()).toContain("no pre-assembled");
  });

  it("dispatches via the Agent tool with subagent_type: PRD_SUBAGENT_TYPE and run_in_background: false", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("subagent_type: PRD_SUBAGENT_TYPE");
    expect(section).toContain("run_in_background: false");
  });

  it("points the dispatched subagent at the contract and the product-spec template", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("references/methodology-contracts/prd.md");
    expect(section).toContain("references/product-spec-template.md");
  });

  it("instructs the subagent to write output at the resolved {SPEC_PATH} (numbered, legacy-aware)", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("`{SPEC_PATH}`");
    expect(section).toContain("`specPath`, `specNumber`, `repos`, `owner`");
  });

  it("states this command does not relay questions/answers -- the subagent conducts its own live turn-by-turn session", () => {
    const section = extractDispatchSection(content);
    expect(section.toLowerCase()).toContain("does not relay questions");
  });
});

describe("prd.md — Structural Validation of the dispatched subagent's output (PRM-1.2)", () => {
  it("checks the file exists and is non-empty", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("### Structural Validation");
    expect(section.toLowerCase()).toContain("exists and is non-empty");
  });

  it("checks for every required top-level section heading from the contract", () => {
    const section = extractDispatchSection(content);
    for (const heading of [
      "Overview",
      "Problem Statement",
      "Users & Context",
      "Features",
      "Technical Constraints",
      "Scope",
      "Priorities & Sequence",
      "Testing Strategy",
      "Resolved Decisions",
      "Success Criteria",
    ]) {
      expect(section).toContain(heading);
    }
  });

  it("checks for no unresolved TBD markers, per the contract's quality bar", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("TBD");
  });

  it("checks every feature section has at least one checkbox acceptance criterion", () => {
    const section = extractDispatchSection(content);
    expect(section).toMatch(
      /Every `### Feature` section contains at least one checkbox acceptance criterion/,
    );
    expect(section).toContain("`- [ ]`");
  });

  it("clarifies structural validation is not a re-grading of content quality/probing depth", () => {
    const section = extractDispatchSection(content);
    expect(section.toLowerCase()).toContain(
      "not a re-grading of content quality",
    );
  });
});

describe("prd.md — Malformed or Failed Response handling falls back to the built-in flow (PRM-1.2)", () => {
  it("retries once with the same PRD_SUBAGENT_TYPE and the same prompt on dispatch failure or Structural Validation failure", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("### Malformed or Failed Response (PRM-1.2)");
    expect(section).toContain("retry once with the same `PRD_SUBAGENT_TYPE`");
  });

  it("falls back to running the built-in flow inline when the retry also fails, not to abandoning the session", () => {
    const section = extractDispatchSection(content);
    expect(section.toLowerCase()).toMatch(
      /fall back to\s+running the built-in flow inline/,
    );
  });

  it("contrasts this with plan-session.md's PSM-1.2, which abandons instead of falling back", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("plan-session.md");
    expect(section).toContain("PSM-1.2");
    expect(section.toLowerCase()).toContain("abandons");
  });

  it("prints a one-line note when the fallback fires", () => {
    const section = extractDispatchSection(content);
    expect(section).toContain("falling back to the");
    expect(section).toContain("built-in PRD flow");
  });

  it("states Phase 5 always runs against a real, structurally valid spec regardless of which path produced it", () => {
    const section = extractDispatchSection(content);
    expect(section.toLowerCase()).toMatch(
      /phase 5 always\s+runs against a real, structurally valid spec/,
    );
  });
});

describe("prd.md — Phase 5 is path-agnostic (PRM-1.2)", () => {
  it("notes Phase 5 runs identically whether the built-in flow or the configured dispatch produced the spec", () => {
    const phase5Idx = content.indexOf("## Phase 5: Summary and Next Steps");
    const printIdx = content.indexOf("Print:", phase5Idx);
    expect(phase5Idx).toBeGreaterThan(-1);
    expect(printIdx).toBeGreaterThan(phase5Idx);
    const section = content.slice(phase5Idx, printIdx);
    expect(section).toContain("PRM-1.2");
    expect(section.toLowerCase()).toContain("path-agnostic");
  });

  it("instructs deriving the summary counts from the written PRODUCT-SPEC.md on the dispatch path, since no in-session tally exists there", () => {
    const phase5Idx = content.indexOf("## Phase 5: Summary and Next Steps");
    const printIdx = content.indexOf("Print:", phase5Idx);
    const section = content.slice(phase5Idx, printIdx);
    expect(section.toLowerCase()).toContain(
      "no such tally exists in this thread",
    );
    expect(section).toContain("derive every count directly from the written");
  });

  it("carves out the two figures that cannot be reconstructed from the artifact: Complexity Flags is omitted and Resolved Decisions drops its Q8/Phase-2b split", () => {
    const phase5Idx = content.indexOf("## Phase 5: Summary and Next Steps");
    const printIdx = content.indexOf("Print:", phase5Idx);
    const section = content.slice(phase5Idx, printIdx);
    expect(section).toContain(
      "Omit the `Complexity Flags:` line entirely when",
    );
    expect(section).toMatch(
      /Print just\s+`Resolved Decisions: \{N decisions recorded\}` on the dispatch path/,
    );
    expect(section).toContain("`(N driven from Q8, N from Phase 2b)` split is not");
  });
});

describe("prd.md — Phase 3 acceptance criteria require automated verification", () => {
  it("requires at least one criterion per feature that maps to automated verification", () => {
    const phase3Idx = content.indexOf("## Phase 3: Draft the spec");
    const phase4Idx = content.indexOf("## Phase 4: User Review and Finalize");
    expect(phase3Idx).toBeGreaterThan(-1);
    expect(phase4Idx).toBeGreaterThan(phase3Idx);
    const section = content.slice(phase3Idx, phase4Idx);
    expect(section).toContain(
      "At least one criterion per feature must map to automated verification",
    );
  });
});

describe("prd.md — numbered specs, repos, owner (PLU-3.2)", () => {
  const step2c = () =>
    content.slice(
      content.indexOf("2c. **Resolve session documents"),
      content.indexOf("3. **Read project documentation**"),
    );

  it("documents the form with --repos, --owner and --initiative", () => {
    expect(content).toContain(
      "/shipwright:prd {session} [--repos a,b] [--owner email] [--initiative id]",
    );
  });

  it("specifies the next-number rule including the legacy PRODUCT-SPEC.md case", () => {
    const s = step2c();
    expect(s).toContain("`SPEC-{NNNN}.md`");
    expect(s).toMatch(/`PRODUCT-SPEC\.md` counts as spec 1/);
    expect(s).toContain("keeps its name");
    expect(s).toContain("`SPEC-0002.md`");
    expect(s).toMatch(/never rename or overwrite the legacy file/);
  });

  it("writes spec 1 as PRODUCT-SPEC.md until plan-session reads numbered specs", () => {
    const s = step2c();
    expect(s).toContain("**Interim spec-1 filename (until PLU-4.2).**");
    expect(s).toMatch(
      /spec 1 of a session that has no specs yet is written as `PRODUCT-SPEC\.md`/,
    );
    expect(s).toContain("Specs 2 and up use `SPEC-{NNNN}.md`");
  });

  it("reads existing content from the docs worktree (replaces the git read order)", () => {
    const s = step2c();
    expect(s).toContain("docs worktree from step 2b2");
    expect(s).toContain("$DOCS_WT/planning/{session}/");
    expect(s).not.toContain("default branch");
  });

  it("stops and says where the documents live when the home repo differs", () => {
    const s = step2c();
    expect(s).toContain("**stop**");
    expect(s).toContain("already lives in {home repo}");
  });

  it("reads the session once with GET /sessions/{slug} instead of probing documents", () => {
    const s = step2c();
    expect(s).toContain("**Session read.**");
    expect(s).toContain("/sessions/{session}");
    expect(s).toContain("`documents[]`");
    expect(content).not.toContain("/documents?session=");
  });

  it("owner follows --owner, remembered email, sender email, interactive ask, blank; never git config", () => {
    const s = step2c();
    const owner = s.slice(s.indexOf("**Owner.**"));
    const order = ["`--owner`", "remember", "`[Name <email>]:`", "local interactive run", "otherwise blank"].map((k) => owner.indexOf(k));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(owner).toContain("Never use `git config user.email`");
    expect(owner).toContain("A missing owner never blocks");
    expect(owner).toContain("PATCH /sessions/{slug}");
    expect(content).not.toMatch(/else `git config user\.email`/);
    expect(s).toMatch(/Only a \*\*new\*\* session needs one/);
    expect(s).toMatch(/Never write the owner/);
    expect(s).not.toContain("GET /tasks/{task-id}");
  });

  it("registers the spec and closes the initiative with one POST /documents carrying originTaskId", () => {
    expect(content).toContain("4a. **Register the document and close the initiative (one call).**");
    expect(content).toContain("POST $SHIPWRIGHT_TASK_STORE_URL/documents");
    expect(content).toContain('"originTaskId": "{task-id}"');
    expect(content).toMatch(/there is no separate close-out call/);
    expect(content).toMatch(/Do not send `state`, `title` or a document `owner` on an existing session/);
    expect(content).not.toContain("Initiative close-out");
    expect(content).not.toContain('"state": "pr_open"');
  });

  it("opens the docs PR and records prUrl through the shared script, not a copied bash block", () => {
    expect(content).toContain("4b. **Open the docs PR and record it.**");
    expect(content).toContain("scripts/open-docs-pr.ts");
    expect(content).toContain('--doc "spec:{N}:$SPEC_DOC_ID"');
    expect(content).toMatch(/never fails the command/);
    expect(content).not.toContain("# prd-docs-pr");
    expect(content).not.toContain("SECRET_PATTERN=");
    expect(content).not.toContain("git worktree add");
    expect(content).not.toContain("4c.");
  });

  it("removed DOCS_API, lazy registration, the registration module and the preflight", () => {
    expect(content).not.toContain("DOCS_API");
    expect(content).not.toContain("Lazy registration");
    expect(content).not.toContain("register-planning-documents");
    expect(content).not.toContain("preflight");
  });

  it("starts each new file with a header line without the owner", () => {
    expect(content).toContain(
      "<!-- shipwright: session={session} repos={repos} spec={NNNN} -->",
    );
    expect(content).toMatch(/never the owner/);
  });

  it("hands off with the two-argument form plan-session accepts today", () => {
    expect(content).toContain("NEXT: /plan-session {repo} {session}");
    expect(content).not.toMatch(/^NEXT: \/plan-session \{session\}$/m);
    expect(content).toContain("The handoff line must contain two arguments");
  });

  it("warns that plan-session does not read SPEC-NNNN.md specs yet", () => {
    expect(content).toContain(
      "⚠ plan-session does not read SPEC-{NNNN}.md files yet (PLU-4.2)",
    );
  });
});

describe("prd.md — concise one-section-at-a-time chat interaction (CSM-2.2)", () => {
  it("defines chat message rules: ask last, max 3 bullets, ~10-line cap", () => {
    const idx = content.indexOf("## Chat Message Rules (CSM-2.2)");
    const phase0Idx = content.indexOf("## Phase 0: Project Context Setup");
    expect(idx).toBeGreaterThan(-1);
    expect(phase0Idx).toBeGreaterThan(idx);
    const section = content.slice(idx, phase0Idx);
    expect(section).toContain("**Ask last.**");
    expect(section).toContain("**Max 3 bullets.**");
    expect(section).toContain("8-10 lines");
    expect(section).toContain("Look right? 1 yes / 2 adjust");
  });

  it("keeps one question at a time", () => {
    expect(content).toContain("**One question at a time**");
  });

  it("Phase 3 presents a bullet summary per section with the ask last, and still writes full text to the spec file", () => {
    const start = content.indexOf("## Phase 3: Draft the spec");
    const end = content.indexOf("## Phase 4: User Review and Finalize");
    const section = content.slice(start, end);
    expect(section).toContain("bullet summary (3-5 bullets");
    expect(section).toContain("with the ask **last**");
    expect(section).toContain("Look right? 1 yes / 2 adjust");
    expect(section).toContain("complete section text is still written to the spec file");
  });

  it("Phase 4 no longer pastes the full spec into chat", () => {
    const start = content.indexOf("## Phase 4: User Review and Finalize");
    const end = content.indexOf("4a. **Register the document**");
    const section = content.slice(start, end);
    expect(section).toContain("Do not paste the assembled spec into chat");
    expect(section).toContain("1 yes / 2 adjust");
  });

  it("Phase 0 summary and complexity flags are condensed to headline + bullets with the ask last", () => {
    expect(content).toContain("**Phase 0 summary (chat).** Condense to a headline plus at most 3 bullets plus the spec path as the link, ask last");
    const start = content.indexOf("## Phase 2b: Complexity Review");
    const end = content.indexOf("## Phase 3: Draft the spec");
    const section = content.slice(start, end);
    expect(section).toContain("one flag per message");
    expect(section).toContain("How to handle? 1 keep as-is / 2 simplify / 3 flag for engineering");
  });

  it("Phase 5 summary is condensed to headline + bullets + links", () => {
    const start = content.indexOf("## Phase 5: Summary and Next Steps");
    const section = content.slice(start);
    expect(section).toContain("The summary is condensed — a headline, at most 3 bullets, and links");
    expect(section).toContain("PRD COMPLETE — {N} features, spec at {SPEC_PATH}");
  });

  // Retired: the previous Phase 3/4/2b/5 wording was pinned only implicitly; the
  // removed verbose text ("Does this look right, or would you like to adjust anything here?",
  // "Here's the complete Product Specification", the "What this means / Business impact"
  // flag block and the per-feature "{N} requirements, {N} acceptance criteria" lines)
  // must not return.
  it("does not contain the retired verbose summary text", () => {
    expect(content).not.toContain("Does this look right, or would you like to adjust anything here?");
    expect(content).not.toContain("Here's the complete Product Specification");
    expect(content).not.toContain("Business impact:");
    expect(content).not.toContain("{N} requirements, {N} acceptance criteria");
  });
});

describe("prd.md — explicit docs worktree (explicit-docs-worktree-2.2)", () => {
  it("sets up the docs worktree (2b2) before the session documents step (2c)", () => {
    const a = content.indexOf("2b2. **Docs worktree.**");
    const c = content.indexOf("2c. **Resolve session documents");
    expect(a).toBeGreaterThan(-1);
    expect(a).toBeLessThan(c);
    const sec = content.slice(a, c);
    expect(sec).toContain(
      "${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}",
    );
    expect(sec).toContain("docs/plan-{session}");
    expect(sec).toContain("fast-forwarded only when clean");
    expect(sec).toContain("--track");
    expect(sec).toContain("origin/main");
    expect(sec).toMatch(/\*\*Never force-remove it\*\*/);
    expect(sec).toContain("a worktree on a different branch stops the command");
  });

  it("runs step 2b2 on the configured PRD_SUBAGENT_TYPE path", () => {
    const i = content.indexOf("**When `PRD_SUBAGENT_TYPE` is non-empty**");
    expect(i).toBeGreaterThan(-1);
    expect(content.slice(i, i + 200)).toContain("step 2b2");
  });

  it("reads existing content from the docs worktree, not git branches", () => {
    const c = content.indexOf("2c. **Resolve session documents");
    const sec = content.slice(c, content.indexOf("**Home repo.**", c));
    expect(sec).toContain("$DOCS_WT/planning/{session}/");
    expect(sec).not.toContain("default branch (`origin/HEAD`)");
  });

  it("writes the spec into the docs worktree and passes --worktree to open-docs-pr.ts", () => {
    expect(content).toContain("Write the approved spec to `$DOCS_WT/{SPEC_PATH}`");
    expect(content).toContain('--worktree "$DOCS_WT"');
    const i = content.indexOf("open-docs-pr.ts");
    expect(content.slice(i, i + 200)).toContain('--worktree "$DOCS_WT"');
  });
});

describe("prd.md — first-token session slug and flag parsing (explicit-docs-worktree-3.1)", () => {
  it("defines {session} once as the first token of $ARGUMENTS", () => {
    expect(content).toContain(
      "`{session}` is defined once, as the first whitespace-separated token of `$ARGUMENTS`",
    );
  });

  it("uses $ARGUMENTS nowhere else (no $ARGUMENTS as a slug)", () => {
    const lines = content.split("\n").filter((l) => l.includes("$ARGUMENTS"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("**Argument parsing:**");
    expect(content).not.toMatch(/planning\/\$ARGUMENTS/);
    expect(content).not.toMatch(/sessions\/\$ARGUMENTS/);
    expect(content).not.toMatch(/plan-\$ARGUMENTS/);
  });

  it("still documents --repos, --owner and --initiative parsing", () => {
    for (const f of ["--repos a,b", "--owner email", "--initiative {task-id}"]) {
      expect(content).toContain(f);
    }
  });

  it("validates a new session slug with the same rule and message as plan-session Step 0.2a", () => {
    const rule = "^[a-z][a-z0-9-]{0,63}$";
    const msg =
      "⚠ Session slug '{session}' must match ^[a-z][a-z0-9-]{0,63}$ (lowercase, starts with a letter, at most 64 characters). Choose a different name and re-run.";
    expect(content).toContain(rule);
    expect(content).toContain(msg);
    const plan = readFileSync(join(import.meta.dir, "..", "plan-session", "SKILL.md"), "utf-8");
    expect(plan).toContain(rule);
    expect(plan).toContain(msg);
  });
});

describe("prd.md — step 4a originTaskId only with --initiative (originating-task-send)", () => {
  const step4a = () => {
    const start = content.indexOf("4a. **Register the document and close the initiative (one call).**");
    expect(start).toBeGreaterThan(-1);
    const end = content.indexOf("\n5. ", start);
    return content.slice(start, end > start ? end : undefined);
  };

  it("sends originTaskId only when --initiative {task-id} was passed", () => {
    const s = step4a();
    expect(s).toContain('Add `"originTaskId": "{task-id}"` when `--initiative {task-id}` was passed');
  });

  it("when --initiative is passed, the initiative task is the one sent as originTaskId", () => {
    const s = step4a();
    expect(s).toContain('"originTaskId": "{task-id}"');
    expect(s).toMatch(/closes that open `initiative`\/`idea`\/`prd` task/);
    expect(s).toMatch(/there is no separate close-out call/);
  });

  it("without --initiative, the registration body has no originTaskId and still runs", () => {
    const s = step4a();
    expect(s).toContain('{"session": "{session}", "kind": "spec", "number": {N}, "repo": "{repo}", "path": "{SPEC_PATH}", "repos": [{repos}]}');
    expect(s).not.toMatch(/originTaskId[^.]*always/);
    expect(s).toMatch(/A failure prints a warning and continues/);
    expect(s).toMatch(/Keep the returned `id` as `SPEC_DOC_ID`/);
  });

  it("the --initiative flag is documented as the only source of the originTaskId", () => {
    expect(content).toContain("it is sent as `originTaskId` in step 4a");
    expect(content).toContain("--initiative {task-id}");
  });
});

// ─── roadmap-first-planning-1.1: the roadmap-first option ─────────────────────

const ROADMAP_FORMAT_PATH = join(
  import.meta.dir,
  "..",
  "..",
  "references",
  "roadmap-format.md",
);

function between(md: string, from: string, to: string): string {
  const start = md.indexOf(from);
  const end = md.indexOf(to, start + from.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return md.slice(start, end);
}

const choiceSection = () =>
  between(content, "## Full Spec or Roadmap First", "## Phase 1: Interactive Discovery");

const roadmapSection = () =>
  between(content, "## Roadmap Mode", "## Important Notes");

describe("prd.md — the full spec or roadmap choice", () => {
  it("is asked after Phase 0 and before Phase 1", () => {
    const research = content.indexOf("4. **Research existing context**");
    const choice = content.indexOf("## Full Spec or Roadmap First");
    expect(research).toBeGreaterThan(-1);
    expect(choice).toBeGreaterThan(research);
    expect(choice).toBeLessThan(content.indexOf("## Phase 1: Interactive Discovery"));
  });

  it("offers full spec or roadmap first", () => {
    expect(choiceSection()).toContain("1 full spec / 2 roadmap first");
  });

  it("suggests the roadmap when the idea looks big, and the user's answer wins", () => {
    const s = choiceSection();
    expect(s).toContain("looks big");
    expect(s).toContain("I'd suggest 2");
    expect(s).toContain("The user's answer wins");
  });

  it("sends full spec into the unchanged Phase 1 flow and roadmap first into Roadmap Mode", () => {
    const s = choiceSection();
    expect(s).toMatch(/`1 full spec` — continue to Phase 1\. Everything from there is unchanged\./);
    expect(s).toMatch(/`2 roadmap first` — go to \*\*Roadmap Mode\*\*/);
  });

  it("is skipped on the configured methodology path, including its fallback, and when nobody can answer", () => {
    const s = choiceSection();
    expect(s).toContain("**Skip it when `PRD_SUBAGENT_TYPE` is non-empty**");
    expect(s).toContain("fallback to the built-in flow");
    expect(s).toContain("`--autonomous`");
    expect(s).toContain("full spec");
  });

  it("says when the session already has a roadmap", () => {
    const s = choiceSection();
    expect(s).toContain("$DOCS_WT/planning/{session}/ROADMAP.md");
    expect(s).toContain("1 write a full spec / 2 update the roadmap");
  });

  it("keeps the roadmap out of the full-spec phases and the dispatch section", () => {
    const phases = between(content, "## Phase 1: Interactive Discovery", "## Phase 5: Summary and Next Steps");
    expect(phases.toLowerCase()).not.toContain("roadmap");
    const phase5 = between(content, "## Phase 5: Summary and Next Steps", "## Roadmap Mode");
    expect(phase5.toLowerCase()).not.toContain("roadmap");
  });
});

describe("prd.md — Roadmap Mode", () => {
  it("replaces Phases 1 to 5 and reads the shared format reference", () => {
    const s = roadmapSection();
    expect(s).toContain("Phases 1 through 5 do not run");
    expect(s).toContain("${CLAUDE_PLUGIN_ROOT}/references/roadmap-format.md");
  });

  it("proposes all phases and settles them, asking only about goal, decisions and order", () => {
    const s = roadmapSection();
    expect(s).toContain("propose **all** the phases");
    expect(s).toContain("Ask only about **goal, decisions and order**");
    expect(s).toContain("Do not run Q1–Q9 or Phase 2b");
  });

  it("writes ROADMAP.md into the docs worktree and never silently overwrites one", () => {
    const s = roadmapSection();
    expect(s).toContain("$DOCS_WT/planning/{session}/ROADMAP.md");
    expect(s).toContain("**Existing roadmap.**");
    expect(s).toContain("Never overwrite or regenerate it");
    expect(s).toContain("only after the user approves");
  });

  it("checks origin/main too, since the docs worktree can lag it", () => {
    expect(choiceSection()).toContain("or on `origin/main`");
    expect(roadmapSection()).toContain(
      'git -C "$DOCS_WT" diff origin/main -- planning/{session}/ROADMAP.md',
    );
  });

  it("opens the docs PR with ROADMAP.md through the shared script, with no --doc", () => {
    const s = roadmapSection();
    const call = s.slice(s.indexOf("open-docs-pr.ts"));
    const block = call.slice(0, call.indexOf("```"));
    expect(block).toContain('--worktree "$DOCS_WT"');
    expect(block).toContain('--file "ROADMAP.md"');
    expect(block).not.toContain("--doc ");
  });

  it("registers no spec or other document and skips steps 4a and 5", () => {
    const s = roadmapSection();
    expect(s).toContain("is not a registered spec document");
    expect(s).toContain("Skip step 4a");
    expect(s).toContain("never call `POST $SHIPWRIGHT_TASK_STORE_URL/documents`");
    expect(s).toContain("Skip step 5");
    expect(s).not.toContain("originTaskId\":");
  });

  it("leaves an --initiative task open", () => {
    expect(roadmapSection()).toContain("Initiative {task-id} stays open");
  });

  it("hands off to plan-session, which plans one roadmap phase per run", () => {
    const s = roadmapSection();
    expect(s).toContain("NEXT: /shipwright:plan-session {repo} {session}");
    expect(s).toContain("It plans one phase per run, starting with phase 1.");
    expect(s).toContain("plan-session takes the phase's repos from the roadmap");
  });
});

describe("references/roadmap-format.md — the shared roadmap format", () => {
  const format = () => readFileSync(ROADMAP_FORMAT_PATH, "utf-8");

  it("has goal, decisions, out of scope, phases and open questions sections", () => {
    for (const heading of [
      "## Goal",
      "## Decisions",
      "## Out of Scope",
      "## Phases",
      "## Open Questions",
    ]) {
      expect(format()).toContain(`\n${heading}\n`);
    }
  });

  it("gives every phase scope, repos, order, dependencies and status", () => {
    const f = format();
    expect(f).toContain("| Order | Phase | Repos | Depends on | Status |");
    expect(f).toContain("**Scope**:");
  });

  it("says for each phase how it lands safely", () => {
    const f = format();
    expect(f).toContain("**Lands safely**:");
    expect(f).toContain("Live afterwards:");
    expect(f).toContain("Could break:");
    expect(f).toContain("Ships on its own:");
  });

  it("marks each open question with the phase that needs the answer", () => {
    expect(format()).toContain("- **Phase {N}**: {question}");
  });

  it("says the roadmap is expected to change and is not a registered spec document", () => {
    const f = format();
    expect(f).toContain("expected to change");
    expect(f).toContain("not a registered spec document");
  });
});
