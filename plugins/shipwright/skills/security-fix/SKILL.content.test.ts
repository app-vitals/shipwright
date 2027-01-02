import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");

let content: string;

beforeAll(() => {
  if (existsSync(SKILL_MD_PATH)) {
    content = readFileSync(SKILL_MD_PATH, "utf-8");
  } else {
    content = "";
  }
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
  it("has frontmatter with name: security-fix", () => {
    expect(content).toContain("name: security-fix");
  });

  it("has frontmatter with a description field", () => {
    expect(content).toMatch(/^description:/m);
  });
});

describe("SKILL.md — reads open PatrolFindings from the store", () => {
  it("reads findings from GET /patrol-findings for the repo", () => {
    expect(content).toContain("/patrol-findings?cronId=");
    expect(content).toContain("status=open");
  });

  it("requires security-scan to have run first", () => {
    expect(content).toContain("/security-scan");
  });

  it("sets taskId back on routed findings", () => {
    expect(content).toContain("/patrol-findings/batch");
    expect(content).toContain('"taskId"');
  });
});

describe("SKILL.md — requires --repo (PCR-3.3)", () => {
  it("documents --repo as required with a usage error", () => {
    expect(content).toContain("`--repo org/repo` — **required**");
    expect(content).toContain("Usage: /security-fix --repo org/repo");
    expect(content).toContain("Error: --repo is required.");
  });

  it("takes the system-cron id via --cron", () => {
    expect(content).toContain("--cron ID");
  });
});

describe("SKILL.md — no repo write path, no legacy state files (PCR-3.3)", () => {
  it("never mentions security-report.md or a docs/ output", () => {
    expect(content).not.toContain("security-report.md");
    expect(content).not.toContain("docs/");
  });

  it("never reads or writes the legacy state files", () => {
    expect(content).not.toContain("security-patrol-ledger");
    expect(content).not.toContain("security-patrol-last-run");
    expect(content).not.toContain("--legacy-shape");
  });

  it("keeps temp files outside the repo", () => {
    expect(content).toContain("mktemp");
  });
});

describe("SKILL.md — three routes plus the credential exception (PCR-3.3)", () => {
  it("documents auto, review and plan route shapes", () => {
    expect(content).toContain(
      "auto = `kind: dev`, `status: pending`, `hitl: false`",
    );
    expect(content).toContain("review = `kind: dev`");
    expect(content).toContain("needs-review:");
    expect(content).toContain("POST /tasks/{id}/unblock");
    expect(content).toContain("plan = `kind: prd`");
  });

  it("stamps routed tasks with originKind cron and the cron id as originRef", () => {
    expect(content).toContain('"originKind": "cron"');
    expect(content).toContain('"originRef": "<CRON_ID>"');
  });

  it("records one run with auto/review/plan metrics", () => {
    expect(content).toContain("cron-run-recorder.ts");
    expect(content).toContain('"auto":N,"review":N,"plan":N');
  });

  it("keeps credential findings as the only hitl:true dev route via /shipwright:hitl", () => {
    expect(content).toContain("the one human-only\nexception");
    expect(content).toContain(
      "`hitl: true`, `kind: dev`, with a\n  `## Human steps`",
    );
    expect(content).toContain("only `hitl: true` dev tasks");
  });

  it("never makes a previously-human finding auto", () => {
    expect(content).toContain("Never-auto rule");
    expect(content).toContain("must never become `auto`");
    expect(content).toContain("never toward `auto`");
    expect(content).toContain("Never auto a previously-human finding");
  });

  it("maps the per-finding authz rule to auto, review or plan, never hitl:true", () => {
    const idx = content.indexOf("| `authz-missing-check`");
    const row = content.slice(idx, idx + 250);
    expect(row).toContain("auto, review or plan");
  });

  it("routes the access-control rules review or plan, never auto", () => {
    for (const rule of [
      "access-control-undeclared-route",
      "access-control-sweep-missing",
      "access-control-custom-rule",
    ]) {
      const row = content
        .split("\n")
        .find((l) => l.startsWith(`| \`${rule}\``));
      expect(row).toBeDefined();
      expect(row).toContain("| true | per-finding | review or plan | false |");
    }
    expect(content).toContain(
      "`access-control-undeclared-route`,\n  `access-control-sweep-missing`",
    );
  });

  it("routes unconfirmable pre-filing findings to review, not auto", () => {
    expect(content).toContain("routes `review`, never `auto`");
  });
});

describe("SKILL.md — Setup: flags", () => {
  it("documents --dry-run flag", () => {
    expect(content).toContain("--dry-run");
  });

  it("documents --rule flag", () => {
    expect(content).toContain("--rule");
  });

  it("instructs to cd into the --repo local clone", () => {
    expect(content).toContain("`cd` into the repo's local clone before Step 1");
  });
});

describe("SKILL.md — bulk task-store POST pattern", () => {
  it("references the /tasks/bulk endpoint", () => {
    expect(content).toContain("/tasks/bulk");
  });

  it("writes a temp file outside the repo before posting", () => {
    expect(content).toContain("security-tasks.json");
    expect(content).toContain("mktemp");
  });
});

describe("SKILL.md — repo-namespaced task ID format", () => {
  it("documents the security-{rule}-{repo-slug}-{YYYY-Www} ID format", () => {
    expect(content).toContain("security-{rule}-{repo-slug}-{YYYY-Www}");
  });

  it("documents repo-slug derivation (last path segment, lowercased)", () => {
    expect(content).toContain("repo-slug");
  });

  it("explains the collision-avoidance rationale", () => {
    const hasRationale =
      content.toLowerCase().includes("collision") ||
      content.toLowerCase().includes("collide");
    expect(hasRationale).toBe(true);
  });
});

describe("SKILL.md — dedup check", () => {
  it("checks source == shipwright", () => {
    expect(content).toContain('source == "shipwright"');
  });

  it("checks title prefix 'Security fix:'", () => {
    expect(content).toContain("Security fix:");
  });

  it("documents the dedup check step (6q.1 style)", () => {
    expect(content.toLowerCase()).toContain("dedup");
  });
});

describe("SKILL.md — dedup check widened to recently-closed done tasks", () => {
  it("queries status=done scoped by repo", () => {
    expect(content).toContain("status=done");
  });

  it("queries using the updatedSince param", () => {
    expect(content).toContain("updatedSince");
  });

  it("documents a 14-day lookback window", () => {
    expect(content).toContain("14-day");
  });

  it("has a distinct skip message for recently-closed done tasks", () => {
    expect(content).toContain("still within 14-day dedup window");
  });

  it("keeps the existing 'task already active' skip message unchanged for open tasks", () => {
    expect(content).toContain("Skipping {rule} — task already active");
  });

  it("distinguishes recently-closed from already-active in the skip wording", () => {
    const hasClosedWording =
      content.toLowerCase().includes("closed {date}") ||
      content.toLowerCase().includes("recently closed") ||
      content.toLowerCase().includes("recently-closed");
    expect(hasClosedWording).toBe(true);
  });

  it("resolves {outcome} from the done task's note field first", () => {
    expect(content).toContain("the done task's `note`");
  });

  it("documents note as the field hitl.md Step 6 sets from the human's close-out summary", () => {
    expect(content).toContain("/shipwright:hitl` Step 6 optionally sets");
  });

  it("falls back to blockedReason, then the literal 'resolved', when note is absent", () => {
    expect(content).toContain("then its `blockedReason`");
    expect(content).toContain('then the literal\n`"resolved"`');
  });
});

describe("SKILL.md — embedded rule classification table", () => {
  const rules = [
    "gitleaks-secret",
    "osv-cve",
    "grype-cve",
    "zizmor-lint",
    "authz-missing-check",
    "access-control-undeclared-route",
    "access-control-sweep-missing",
    "access-control-custom-rule",
    "secret-weak-compare",
    "hardcoded-credential",
    "posture-security-md-missing",
    "posture-cve-scan-missing",
    "posture-cve-scan-stale",
    "posture-sbom-missing",
    "posture-branch-protection-missing",
  ];

  for (const rule of rules) {
    it(`classifies rule ${rule}`, () => {
      expect(content).toContain(rule);
    });
  }

  it("routes posture-cve-scan-missing auto, PR-worthy, pointing at the workflow template", () => {
    const row = content
      .split("\n")
      .find((l) => l.startsWith("| `posture-cve-scan-missing`"));
    expect(row).toBeDefined();
    expect(row).toContain("| true | never | auto | false |");
    expect(row).toContain(".github/workflows/dependency-scan.yml");
    expect(row).toContain("references/dependency-scan-workflow-template.md");
  });

  it("queues the add-CI-scan task: Step 3 queues PR-worthy rows and the referenced template exists", () => {
    expect(content).toContain(
      "Filter to rules with `PR-worthy: true` in the Step 2 table.",
    );
    expect(
      existsSync(
        join(
          import.meta.dir,
          "../../references/dependency-scan-workflow-template.md",
        ),
      ),
    ).toBe(true);
  });

  it("proposes a met entry for review instead of a second scanner", () => {
    const step = content.slice(
      content.indexOf("## Step 4.5:"),
      content.indexOf("## Step 5:"),
    );
    expect(step).toContain("scripts/dependency-scan-proof.ts");
    expect(step).toContain("Route `review`");
    expect(step).toContain("older versions reject the whole file");
  });

  it("queues neither task when a candidate job's CI status is unreadable", () => {
    const step = content.slice(
      content.indexOf("## Step 4.5:"),
      content.indexOf("## Step 5:"),
    );
    expect(step).toContain("Exit 3 means CI status could not be read");
    expect(step).toContain("drop the group for this run");
  });

  it("does not depend on references/principles.md (that's a different rule set)", () => {
    expect(content).not.toContain("references/principles.md");
  });
});

describe("SKILL.md — stale and failed scan workflows are filed", () => {
  const STALE_RULES = [
    "posture-image-scan-stale",
    "posture-cve-scan-stale",
    "posture-sast-scan-stale",
  ];
  const rowOf = (id: string) =>
    content.split("\n").find((l) => l.startsWith(`| \`${id}\` |`));
  const section = (from: string, to: string) =>
    content.slice(content.indexOf(from), content.indexOf(to));

  for (const rule of STALE_RULES) {
    it(`files ${rule} as an auto agent task`, () => {
      expect(rowOf(rule)).toContain("| true | never | auto | false |");
    });

    it(`no longer leaves ${rule} for manual triage`, () => {
      const step3 = section("## Step 3: Filter", "## Step 3.5:");
      expect(step3).not.toMatch(
        new RegExp(`${rule}[^.]*left for manual triage`),
      );
    });
  }

  it("re-runs the staleness script before filing and files nothing when unknown", () => {
    const step = section("### Stale-scan groups", "## Step 3.5:").replace(
      /\s+/g,
      " ",
    );
    expect(step).toContain("workflow-staleness.ts");
    expect(step).toContain("`fresh` → drop");
    expect(step).toContain("`unknown` → drop");
  });

  it("tells the implementer to diagnose, fix, and block for access or a secret", () => {
    const step = section("### 6.3", "### 6.4").replace(/\s+/g, " ");
    expect(step).toContain("Diagnose the failed or missing run");
    expect(step).toContain("fix the workflow");
    expect(step).toContain("access or a secret");
    expect(step).toContain("`reasonCode: access_required`");
  });

  it("keeps the staleness thresholds out of the fix skill", () => {
    expect(content).not.toMatch(/\b3 days\b/);
  });
});

describe("SKILL.md — credential-rotation findings route through HITL", () => {
  it("mentions requires-credential-action", () => {
    expect(content).toContain("requires-credential-action");
  });

  it("has a ## Human steps section", () => {
    expect(content).toContain("## Human steps");
  });

  it("references /shipwright:hitl", () => {
    expect(content).toContain("/shipwright:hitl");
  });

  it("states credential-rotation findings are never auto-remediated", () => {
    const hasNeverAutoRemediate =
      content.toLowerCase().includes("never auto-remediated") ||
      content.toLowerCase().includes("never autonomously") ||
      content.toLowerCase().includes("not auto-remediated");
    expect(hasNeverAutoRemediate).toBe(true);
  });

  it("classifies gitleaks-secret as HITL: always / requires-credential-action: true", () => {
    const gitleaksSection = content.slice(
      content.indexOf("gitleaks-secret"),
      content.indexOf("gitleaks-secret") + 400,
    );
    expect(gitleaksSection).toContain("always");
    expect(gitleaksSection.toLowerCase()).toContain("true");
  });

  it("classifies hardcoded-credential as HITL: always / requires-credential-action: true", () => {
    const idx = content.indexOf("| `hardcoded-credential`");
    expect(idx).toBeGreaterThan(-1);
    const section = content.slice(idx, idx + 400);
    expect(section).toContain("always");
  });
});

describe("SKILL.md — at least one autonomous PR-worthy rule is HITL: never", () => {
  it("classifies osv-cve as HITL: never", () => {
    const idx = content.indexOf("| `osv-cve`");
    expect(idx).toBeGreaterThan(-1);
    const section = content.slice(idx, idx + 200);
    expect(section).toContain("never");
  });
});

describe("SKILL.md — Constraints section", () => {
  it("has a ## Constraints section", () => {
    expect(content).toMatch(/## Constraints/);
  });

  it("declares queue-only behavior (never opens PRs)", () => {
    expect(content.toLowerCase()).toContain("never opens prs");
  });

  it("declares one task per rule", () => {
    expect(content.toLowerCase()).toContain("one task per rule");
  });
});

describe("SKILL.md — Error Handling section", () => {
  it("has an ## Error Handling section", () => {
    expect(content).toMatch(/## Error Handling/);
  });
});

describe("SKILL.md — honors suppressions (.shipwright/suppressions.yml)", () => {
  it("re-checks suppressions between filtering and dry-run/dedup", () => {
    const step = content.indexOf("## Step 3.5: Re-check Suppressions");
    expect(step).toBeGreaterThan(
      content.indexOf("## Step 3: Filter and Group Findings"),
    );
    expect(step).toBeLessThan(content.indexOf("## Step 5: Dry-Run Output"));
  });

  it("reads .shipwright/suppressions.yml via the shared script", () => {
    expect(content).toContain(".shipwright/suppressions.yml");
    expect(content).toContain('suppressions.ts" --filter');
  });

  it("uses a skip message distinct from the active/recently-closed ones", () => {
    expect(content).toMatch(
      /Skipping .* suppressed in \.shipwright\/suppressions\.yml/,
    );
    expect(content).toContain(
      "Skipped (suppressed in .shipwright/suppressions.yml)",
    );
  });

  it("only treats osv/grype/posture findings as suppression candidates", () => {
    expect(content).toContain('{rule: "osv"|"grype", cve');
  });
});

describe("PLU-4.4 origin provenance", () => {
  it("files tasks with originKind cron and the system-cron id as originRef", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"originKind": "cron"');
    expect(text).toContain('"originRef": "<CRON_ID>"');
  });

  it("still writes source unchanged", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"source": "security-fix"');
  });
});

describe("SKILL.md — task branch is derived from the task id", () => {
  it("uses fix/{task-id-lowercased} so branches never repeat across repos or weeks", () => {
    expect(content).toContain('"branch": "fix/{task-id-lowercased}"');
  });

  it("no longer uses the colliding description-based branch template", () => {
    expect(content).not.toContain("fix/security-{rule}-{short-description}");
  });
});

describe("security-fix — queued tasks carry priority low", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  it("sets priority low in the task template", () => {
    expect(skill).toContain('"priority": "low"');
  });
});

describe("SKILL.md — SECURITY.md template sections", () => {
  it("template includes both sections and the public-repo warning", () => {
    expect(content).toContain("## Security model");
    expect(content).toContain("## Not vulnerabilities");
    expect(content).toContain(
      "never write internal hostnames or credential locations",
    );
  });
});

describe("SKILL.md — contract-driven rules are routed and scanned", () => {
  const scan = readFileSync(
    join(import.meta.dir, "..", "security-scan", "SKILL.md"),
    "utf8",
  );
  const ids = [
    "posture-security-contract-missing",
    "posture-security-contract-incomplete",
    "posture-sast-scan-missing",
    "posture-sast-scan-stale",
    "sast-finding",
    "access-control-undeclared-route",
    "access-control-sweep-missing",
  ];
  for (const id of ids) {
    it(`${id} is in the security-fix routing table and the security-scan rule list`, () => {
      expect(content).toMatch(new RegExp(`^\\| \`${id}\` \\|`, "m"));
      expect(scan).toContain(id);
    });
  }

  it("never routes a model-judged contract rule auto", () => {
    // The stale rule is decided by a script, not by a model (see below).
    const judged = ids.filter(
      (i) => i !== "sast-finding" && i !== "posture-sast-scan-stale",
    );
    for (const id of judged) {
      const row = content
        .split("\n")
        .find((l) => l.startsWith(`| \`${id}\` |`));
      expect(row).toBeDefined();
      expect(row).not.toMatch(/\| auto \|/);
    }
  });

  it("pins the exact columns of the new posture and SAST routing rows", () => {
    const rowOf = (id: string) =>
      content.split("\n").find((l) => l.startsWith(`| \`${id}\` |`));
    expect(rowOf("posture-sast-scan-missing")).toContain(
      "| true | never | review | false |",
    );
    expect(rowOf("posture-security-contract-missing")).toContain(
      "| true | never | review | false |",
    );
    expect(rowOf("posture-security-contract-incomplete")).toContain(
      "| true | never | review | false |",
    );
    expect(rowOf("sast-finding")).toContain(
      "| true | per-finding | auto, review or plan | false |",
    );
  });

  it("routes a sast-finding auto only when every catalog option of its class is auto, otherwise review", () => {
    const row = content
      .split("\n")
      .find((l) => l.startsWith("| `sast-finding` |"));
    expect(row).toBeDefined();
    expect(row).toContain(
      "`auto` only when every fix option of that class has catalog `route: auto`",
    );
    expect(row).toContain(
      "`review` whenever the class has any non-auto option or no catalog options",
    );
    expect(row).not.toContain("the catalog fix option the finding names");
  });

  it("Step 4 follows the Route column, not HITL, for review-routed never rows", () => {
    const step4 = content.slice(
      content.indexOf("## Step 4: Route Each Group"),
      content.indexOf("## Step 5:"),
    );
    expect(step4).toContain("the rule's Step 2 **Route** is `auto`");
    expect(step4).not.toContain("the rule is `HITL: never`");
    const review = step4.slice(step4.indexOf("- **review**"));
    for (const id of [
      "posture-security-contract-missing",
      "posture-security-contract-incomplete",
      "posture-sast-scan-missing",
      "sast-finding",
    ]) {
      expect(review).toContain(`\`${id}\``);
    }
    expect(review).toContain("any non-auto fix option");
  });

  it("queued contract-driven tasks carry class, evidence and options with a recommendation", () => {
    expect(content).toContain("catalog\n**class** id");
    expect(content).toContain("**evidence**");
    expect(content).toContain("**fix option**");
    expect(content).toContain("**Recommended**");
  });

  it("hints posture contract rules with rule: posture, not rule: contract", () => {
    expect(content).toContain(
      "For `access-control-*` and `sast-finding` only, also carry the catalog",
    );
    expect(content).toContain("`rule: posture`,\n`match: {path}`");
  });

  it("names where the contract suppression class comes from", () => {
    expect(content).toContain("bracketed `[<class id>]` suffix");
    expect(content).toContain("`access-control-gap` for `access-control-*`");
  });

  it("contract suppression hint is accepted_risk with expires, never false_positive", () => {
    expect(content).toContain(
      "`status: accepted_risk` with `expires`; `false_positive` is rejected for this file-wide key",
    );
  });

  it("re-checks contract findings against contract suppressions", () => {
    expect(content).toContain('{rule: "contract", class, path}');
  });
});

describe("security-fix — duplicate check counts every open task", () => {
  it("queries all open tasks for the repo, following nextCursor", () => {
    const text = content;
    expect(text).toContain(
      "/tasks?state=open&repo={url-encoded-repo}&limit=1000",
    );
    expect(text).toMatch(/until `nextCursor` is `null`/);
  });

  it("no longer lists a partial set of open statuses", () => {
    expect(content).not.toMatch(
      /status=(pending|in_progress|blocked)[,&]|pending ?\/ ?in[_-]progress|pending \+ in_progress|(two|three) active statuses/,
    );
  });
});

describe("security-fix — test-code results are judged before filing", () => {
  const section = (from: string, to: string) =>
    content
      .slice(content.indexOf(from), content.indexOf(to))
      .replace(/\s+/g, " ");
  const step = () => section("## Step 3.6:", "## Step 4:");

  it("judges after the suppression re-check and before routing and dry-run", () => {
    const at = content.indexOf("## Step 3.6: Judge Test-Code Results");
    expect(at).toBeGreaterThan(content.indexOf("## Step 3.5:"));
    expect(at).toBeLessThan(content.indexOf("## Step 4:"));
  });

  it("judges each result of every rule that points at test code", () => {
    expect(step()).toContain("one entry in a finding's `detail.findings` list");
    expect(step()).toContain(
      "For every rule, judge each result that points at a file in test code",
    );
  });

  it("reads the code and files only a real risk, with three examples", () => {
    expect(step()).toContain("tests, fixtures, end-to-end suites");
    expect(step()).toContain("Read the code");
    expect(step()).toContain("not a fixed path list");
    expect(step()).toContain("only when there is a real risk");
    expect(step()).toContain(
      "a real-looking credential (an obvious fake placeholder is not one)",
    );
    expect(step()).toContain("a helper that also ships");
    expect(step()).toContain("CI code that can reach secrets");
    expect(step()).toContain("When unsure, keep it");
  });

  it("handles results outside test code as before", () => {
    expect(step()).toContain("Results outside test code are handled as before");
  });

  it("leaves skipped results out of the task and its counts", () => {
    expect(step()).toContain("out of the task's findings list and `{count}`");
    expect(step()).toContain(
      "a group with other results still files with those",
    );
    expect(step()).toContain("Do not rewrite the stored PatrolFinding");
  });

  it("files no task and does not resolve a finding whose results are all skipped", () => {
    expect(step()).toContain("files no task");
    expect(step()).toContain("is not marked resolved");
    expect(step()).toContain(
      "stays `open` with no `taskId`, so a later run judges it again",
    );
  });

  it("counts only a fully skipped finding towards `skipped`", () => {
    expect(step()).toContain(
      "It counts towards `skipped`; a partly skipped group does not",
    );
  });

  it("never quotes a credential value in a skip line", () => {
    expect(step()).toContain("never quote a credential value");
  });

  it("prints skipped results with a reason on early stop, dry run and summary", () => {
    const line = "Skipped (test code): {rule} — {file}:{line} — {reason}";
    expect(step()).toContain(
      "Skipped (test code): {rule} — {file}:{line}[, {file}:{line}] — {reason}",
    );
    expect(step()).toContain("one line per rule and reason");
    expect(step()).toContain(
      "If no groups remain, print those lines and `No PR-worthy findings to queue.` and stop",
    );
    expect(section("## Step 5:", "## Step 6:")).toContain(line);
    expect(section("### 6.6 Print Summary", "## Error Handling")).toContain(
      line,
    );
  });
});

describe("security-fix — tasks follow the patrol task standard", () => {
  /** A slice between two headings, whitespace collapsed. */
  const section = (from: string, to: string) => {
    const a = content.indexOf(from);
    const b = content.indexOf(to, a + from.length);
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    return content.slice(a, b).replace(/\s+/g, " ");
  };
  const judge = () => section("## Step 3.7:", "## Step 4:");
  const route = () => section("## Step 4: Route", "## Step 4.5:");
  const scanJob = () => section("## Step 4.5:", "## Step 5:");
  const json = () => section("### 6.2 Build Task JSON", "### 6.3");
  const description = () => section("### 6.3", "### 6.4");
  const credential = () => section("### 6.4", "### 6.5");
  const standardLines = [
    "Verdict: real debt | false alarm | rule weakness",
    "Evidence:",
    "Risk:",
  ];

  it("follows the standard reference for every task", () => {
    expect(judge()).toContain("references/patrol-task-standard.md");
    expect(judge()).toContain("every task");
  });

  it("puts acceptanceCriteria, complexity and model in the task JSON", () => {
    expect(json()).toContain('"acceptanceCriteria": [');
    expect(json()).toContain("Test decision:");
    expect(json()).toContain('"complexity":');
    expect(json()).toContain('"model": "haiku | sonnet | opus"');
    expect(json()).toContain("plan-session");
    expect(json()).toContain("plan and credential tasks");
  });

  it("puts the verdict lines above the Rule trailer in both descriptions", () => {
    for (const body of [description(), credential()]) {
      const rule = body.indexOf("Rule: {rule}");
      for (const line of standardLines) {
        expect(body.indexOf(line)).toBeGreaterThan(-1);
        expect(body.indexOf(line)).toBeLessThan(rule);
      }
      expect(body).toContain("Recommendation: {what} because {why}.");
    }
  });

  it("puts a blocked task's recommendation after the question", () => {
    const reason =
      "needs-review: <question> Recommendation: <what> because <why>.";
    expect(json()).toContain(reason);
    expect(route()).toContain(reason);
  });

  it("gives every fixed review reason a recommendation with why", () => {
    expect(scanJob()).toMatch(
      /If so, unblock to propose it as a met entry\. Recommendation: [^"]+ because [^"]+\."/,
    );
    expect(scanJob()).toMatch(
      /repair that job[^.]*Recommendation: .+? because /,
    );
  });

  it("gives the scanning-job task the standard fields", () => {
    for (const field of [
      "Verdict: false alarm",
      "Evidence:",
      "Risk:",
      "`acceptanceCriteria`",
      "Test decision:",
      "`complexity: 1`",
      "`model: haiku`",
    ])
      expect(scanJob()).toContain(field);
  });

  it("keeps secret values out of credential tasks and keeps Human steps", () => {
    expect(credential()).toContain("Never quote a secret value");
    expect(credential()).toContain("## Human steps");
  });

  it("lists callers and adds repo pattern rules before filing", () => {
    expect(judge()).toContain("List the callers");
    expect(judge()).toContain("over-broad-grant");
    expect(judge()).toContain("repo pattern rules");
  });

  it("treats the table route as a minimum and names what goes to plan", () => {
    expect(route()).toContain("The table route is a minimum");
    expect(route()).toContain(
      "raise a group to `plan` when its fix involves any of",
    );
    for (const trigger of [
      "more than one task",
      "a design choice",
      "a change to access or behavior",
      "a new blocking check",
    ])
      expect(route()).toContain(trigger);
    expect(route()).toContain("never lower");
    expect(route()).toContain("both findings go to a person: `plan`");
  });

  it("files a false alarm or weak rule for a person, one task per rule", () => {
    expect(judge()).toContain("`false alarm` or `rule weakness`");
    expect(judge()).toContain("never `auto`");
    expect(judge()).toContain("one task per rule");
    expect(judge()).toContain("evidence");
    expect(judge()).toContain("exact proposed entry");
  });

  it("carries mixed verdicts of one rule in one task routed to a person", () => {
    expect(judge()).toContain("mixes real debt");
    expect(judge()).toContain("routed for a person");
  });

  it("says what stops refiling a rule with no suppression entry", () => {
    for (const phrase of [
      "no suppression entry",
      "`.betterleaksignore`",
      "`.github/zizmor.yml`",
      "`auth.public_routes`",
      "Closing the task is not an exemption",
    ])
      expect(judge()).toContain(phrase);
  });

  it("does not file what Step 3 drops or Step 3.6 skips as a false alarm", () => {
    expect(judge()).toContain("gone or already fixed");
    expect(judge()).toContain("Step 3.6 skips");
  });
});

describe("security-fix — Critical image CVEs are filed", () => {
  const section = (from: string, to: string) =>
    content
      .slice(content.indexOf(from), content.indexOf(to))
      .replace(/\s+/g, " ");
  const row = () =>
    content.split("\n").find((l) => l.startsWith("| `image-cve` |")) ?? "";
  const filter = () => section("### `image-cve` results", "## Step 3.5:");

  it("has a PR-worthy row that never defaults to auto", () => {
    expect(row()).toContain(
      "| true | per-finding | auto, review or plan | false |",
    );
    expect(row()).toContain("changes no behavior");
  });

  it("files only the Critical results", () => {
    expect(filter()).toContain("`severity: critical`");
    expect(filter()).toContain("out of the task's findings list and `{count}`");
    expect(filter()).toContain("files no task");
    expect(filter()).toContain("is not marked resolved");
  });

  it("never routes a record without per-result severity auto", () => {
    expect(filter()).toContain("no per-result `severity`");
    expect(filter()).toContain("route `review`, never `auto`");
  });

  it("verifies against the Dockerfile, not the image name", () => {
    expect(filter()).toContain("`file` is an image name, not a repo path");
    expect(filter()).toContain("the Dockerfile that builds that image");
    expect(filter()).toContain(
      "When you cannot identify the Dockerfile, keep the result and route `review`",
    );
  });

  it("allows auto only for a confirmed no-behavior upgrade", () => {
    const route = section("## Step 4: Route", "## Step 4.5:");
    expect(route).toContain(
      "`auto` only when reading the Dockerfile and lockfiles confirms the upgrade changes no behavior",
    );
    expect(route).toContain("`review` when that cannot be confirmed");
    expect(route).toContain("`plan` when behavior changes");
  });

  it("re-checks grype suppressions for image-cve", () => {
    const step = section("## Step 3.5:", "## Step 3.6:");
    expect(step).toContain("`grype-cve`, `image-cve`");
    expect(step).toContain("`image-cve` uses `rule: grype`");
  });
});

describe("security-fix — a missing CODEOWNERS goes to a person", () => {
  const row = () =>
    content
      .split("\n")
      .find((l) => l.startsWith("| `posture-codeowners-missing` |")) ?? "";

  it("routes plan, never auto", () => {
    expect(row()).toContain("| true | always | plan | false |");
  });

  it("carries a recommendation with why, for the person to confirm", () => {
    expect(row()).toContain("who approves what");
    expect(row()).toContain("Recommendation:");
    expect(row()).toContain("because");
    expect(row()).toContain("proposal the person confirms");
    expect(row()).toContain("require code owner review");
    expect(row()).toContain("Never put an email address");
  });
});
