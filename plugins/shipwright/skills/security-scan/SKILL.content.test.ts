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
  it("has frontmatter with name: security-scan", () => {
    expect(content).toContain("name: security-scan");
  });

  it("has frontmatter with a description field", () => {
    expect(content).toMatch(/^description:/m);
  });
});

describe("SKILL.md — report-only, no code changes", () => {
  it("declares it makes no code changes", () => {
    expect(content).toContain("No code changes");
  });

  it("declares no git operations", () => {
    expect(content).toContain("No git operations");
  });

  it("declares no PR creation", () => {
    expect(content).toContain("No PR creation");
  });

  it("has a Constraints section", () => {
    expect(content).toMatch(/## Constraints/);
  });
});

describe("SKILL.md — three-tier structure", () => {
  it("documents Tier 1 (real binaries)", () => {
    expect(content).toContain("Tier 1");
  });

  it("documents Tier 2 (LLM-driven checks)", () => {
    expect(content).toContain("Tier 2");
  });

  it("documents Tier 3 (posture checks)", () => {
    expect(content).toContain("Tier 3");
  });
});

describe("SKILL.md — Tier 1 pinned-version + sha256 download steps", () => {
  const tools = ["gitleaks", "grype", "syft", "zizmor"];

  for (const tool of tools) {
    it(`documents a download step for ${tool}`, () => {
      expect(content).toContain(tool);
    });
  }

  it("uses sha256sum -c checksum verification (matching ci.yml gitleaks pattern)", () => {
    expect(content).toContain("sha256sum -c");
  });

  it("uses curl -sSfL to download pinned release assets", () => {
    expect(content).toContain("curl -sSfL");
  });

  it("pins the gitleaks version matching ci.yml (v8.27.2)", () => {
    expect(content).toContain("v8.27.2");
  });

  it("references pinned release download URLs for each tool", () => {
    expect(content).toContain("github.com/gitleaks/gitleaks/releases/download");
    expect(content).toContain("github.com/anchore/grype/releases/download");
    expect(content).toContain("github.com/anchore/syft/releases/download");
    expect(content).toContain("github.com/zizmorcore/zizmor/releases/download");
  });
});

describe("SKILL.md — Step 3.1 gitleaks .gitleaksignore auto-discovery", () => {
  it("documents that .gitleaksignore is auto-discovered at the scan source root", () => {
    expect(content).toContain(".gitleaksignore");
  });

  it("documents the fingerprint format commit:file:rule:startLine", () => {
    expect(content).toContain("commit:file:rule:startLine");
  });

  it("documents that suppression entries are added only via human HITL confirmation", () => {
    const text = content.toLowerCase();
    const hasHITL =
      text.includes("hitl") ||
      text.includes("human") ||
      text.includes("closing");
    const hasNeverAuto =
      text.includes("never automatically") ||
      text.includes("not automatically") ||
      text.includes("human confirming") ||
      text.includes("only");
    expect(hasHITL && hasNeverAuto).toBe(true);
  });
});

describe("SKILL.md — per-tool fallback behavior", () => {
  it("documents that a failed tool download is skipped, not fatal", () => {
    const hasFallback =
      content.toLowerCase().includes("fallback") ||
      content.toLowerCase().includes("skip");
    expect(hasFallback).toBe(true);
  });

  it("states the scan never aborts because one tool failed to download", () => {
    const hasNeverAbort =
      content.includes("never fail") ||
      content.includes("never abort") ||
      content.includes("must never fail") ||
      content.includes("do not fail") ||
      content.includes("continue with the remaining");
    expect(hasNeverAbort).toBe(true);
  });

  it("notes the gap in the report when a tool is skipped", () => {
    expect(content.toLowerCase()).toContain("download failed");
  });
});

describe("SKILL.md — Trivy exclusion note", () => {
  it("explicitly excludes Trivy", () => {
    expect(content).toContain("Trivy");
  });

  it("references the March 2026 supply-chain compromise advisory", () => {
    expect(content).toContain("GHSA-69fq-xp46-6x23");
  });

  it("states Grype+Syft are used instead", () => {
    const hasReplacement =
      content.includes("Grype") && content.includes("Syft");
    expect(hasReplacement).toBe(true);
  });
});

describe("SKILL.md — Tier 2 LLM-driven checks", () => {
  it("replaces the single-sentence authz heuristic with a contract-driven access-control review", () => {
    const start = content.indexOf("## Step 4");
    const section = content.slice(start, content.indexOf("## Step 5:", start));
    expect(section).not.toContain("Look for sensitive routes/handlers missing");
    expect(section).toContain("security-access-control.ts");
    for (const id of [
      "access-control-undeclared-route",
      "access-control-sweep-missing",
      "access-control-custom-rule",
    ])
      expect(section).toContain(id);
    expect(section).toContain("auth.public_routes");
    expect(section).toContain("auth.sweep_tests");
    expect(section).toContain("--verify");
    expect(section).toContain("deny unless declared");
    expect(section).toContain("access-control-gap");
    expect(section).toContain("never mark one `auto`");
  });

  it("states severity per catalog policy and keeps authz-missing-check compatible", () => {
    const start = content.indexOf("## Step 4");
    const section = content.slice(start, content.indexOf("## Step 5:", start));
    expect(section).toContain("`high` when the contract declares");
    expect(section).toContain("`medium` when only");
    expect(section).toContain("authz-missing-check` compatibility");
  });

  it("lists the access-control rule ids in the Step 6 record shape", () => {
    const shape = content.slice(content.indexOf("## Step 6:"));
    for (const id of [
      "authz-missing-check",
      "access-control-undeclared-route",
      "access-control-sweep-missing",
      "access-control-custom-rule",
    ])
      expect(shape).toContain(id);
  });

  it("mentions hardcoded credential checks", () => {
    const hasCreds =
      content.toLowerCase().includes("hardcoded credential") ||
      content.toLowerCase().includes("hardcoded-credential");
    expect(hasCreds).toBe(true);
  });
});

describe("SKILL.md — Step 4 security contract assessor (run first)", () => {
  const step4 = () => {
    const start = content.indexOf("## Step 4");
    const end = content.indexOf("## Step 5:", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return content.slice(start, end);
  };

  it("runs security-contract-gaps.ts against PWD and keeps skippedChecks", () => {
    const section = step4();
    expect(section).toContain("security-contract-gaps.ts");
    expect(section).toContain('"$PWD"');
    expect(section).toContain("skippedChecks");
    expect(section).toContain("limited input, not the whole review");
  });

  it("does not reference the unset SCAN_ROOT", () => {
    expect(step4()).not.toContain("$SCAN_ROOT");
  });

  it("runs the assessor before check 1", () => {
    const section = step4();
    const assessor = section.indexOf("security-contract-gaps.ts");
    const check1 = section.indexOf("1. **Access-control review");
    expect(assessor).toBeGreaterThanOrEqual(0);
    expect(check1).toBeGreaterThanOrEqual(0);
    expect(assessor).toBeLessThan(check1);
  });
});

describe("SKILL.md — Tier 3 posture checks", () => {
  it("checks for SECURITY.md presence", () => {
    expect(content).toContain("SECURITY.md");
  });

  it("checks for SBOM presence", () => {
    expect(content).toContain("SBOM");
  });

  it("checks branch-protection status", () => {
    expect(content.toLowerCase()).toContain("branch protection");
  });
});

describe("SKILL.md — environment-artifact noise filtering (Tier 1 scan targets)", () => {
  it("excludes node_modules from grype's scan target via --exclude", () => {
    const grypeSection = content.slice(
      content.indexOf("### 3.3 grype"),
      content.indexOf("### 3.4 syft"),
    );
    expect(grypeSection).toContain("--exclude");
    expect(grypeSection).toContain("node_modules");
  });

  it("excludes worktrees from grype's scan target via --exclude", () => {
    const grypeSection = content.slice(
      content.indexOf("### 3.3 grype"),
      content.indexOf("### 3.4 syft"),
    );
    expect(grypeSection).toContain("--exclude");
    expect(grypeSection).toContain("worktrees");
  });

  it("excludes node_modules and worktrees from syft's scan target via --exclude", () => {
    const syftSection = content.slice(
      content.indexOf("### 3.4 syft"),
      content.indexOf("### 3.5 zizmor"),
    );
    expect(syftSection).toContain("--exclude");
    expect(syftSection).toContain("node_modules");
    expect(syftSection).toContain("worktrees");
  });

  it("explains the rationale: leftover worktree/node_modules artifacts causing false-positive noise", () => {
    const text = content.toLowerCase();
    const hasRationale =
      text.includes("false-positive") || text.includes("false positive");
    const mentionsArtifacts =
      text.includes("environment artifact") ||
      text.includes("scan-environment noise");
    expect(hasRationale).toBe(true);
    expect(mentionsArtifacts).toBe(true);
  });
});

describe("SKILL.md — Tier 1 tool binaries staged outside the scan target", () => {
  it("establishes a mktemp -d staging directory before Step 3.1's gitleaks download", () => {
    const mktempIndex = content.indexOf("mktemp -d");
    const gitleaksStepIndex = content.indexOf("### 3.1 gitleaks");
    expect(mktempIndex).toBeGreaterThan(-1);
    expect(gitleaksStepIndex).toBeGreaterThan(-1);
    expect(mktempIndex).toBeLessThan(gitleaksStepIndex);
  });

  it("stores the staging directory in a reusable shell variable", () => {
    expect(content).toMatch(/TOOLS_DIR=.*mktemp -d/);
  });

  for (const tool of ["gitleaks", "grype", "syft", "zizmor"]) {
    it(`downloads ${tool} into the staging directory, not the repo root`, () => {
      const sectionHeader = `### 3.${{ gitleaks: 1, grype: 3, syft: 4, zizmor: 5 }[tool]} ${tool}`;
      const startIndex = content.indexOf(sectionHeader);
      expect(startIndex).toBeGreaterThan(-1);
      const nextHeaderMatch = content
        .slice(startIndex + 1)
        .search(/\n### 3\.\d/);
      const endIndex =
        nextHeaderMatch === -1
          ? content.length
          : startIndex + 1 + nextHeaderMatch;
      const section = content.slice(startIndex, endIndex);
      expect(section).toContain("$TOOLS_DIR");
      // The curl -o destination must not be a bare filename in the repo root.
      const curlLine = section
        .split("\n")
        .find((line) => line.trim().startsWith("curl -sSfL"));
      expect(curlLine).toBeDefined();
      expect(curlLine).toContain("$TOOLS_DIR");
    });
  }

  it("invokes grype from the staging directory while still scanning the repo root (dir:.)", () => {
    const grypeSection = content.slice(
      content.indexOf("### 3.3 grype"),
      content.indexOf("### 3.4 syft"),
    );
    expect(grypeSection).toMatch(/\$TOOLS_DIR\/grype"? dir:\./);
  });

  it("invokes syft from the staging directory while still scanning the repo root (dir:.)", () => {
    const syftSection = content.slice(
      content.indexOf("### 3.4 syft"),
      content.indexOf("### 3.5 zizmor"),
    );
    expect(syftSection).toMatch(/\$TOOLS_DIR\/syft"? dir:\./);
  });

  it("still passes the node_modules/worktrees --exclude flags on grype's dir:. invocation", () => {
    const grypeSection = content.slice(
      content.indexOf("### 3.3 grype"),
      content.indexOf("### 3.4 syft"),
    );
    expect(grypeSection).toContain("--exclude './node_modules/**'");
    expect(grypeSection).toContain("--exclude './worktrees/**'");
  });

  it("still passes the node_modules/worktrees --exclude flags on syft's dir:. invocation", () => {
    const syftSection = content.slice(
      content.indexOf("### 3.4 syft"),
      content.indexOf("### 3.5 zizmor"),
    );
    expect(syftSection).toContain("--exclude './node_modules/**'");
    expect(syftSection).toContain("--exclude './worktrees/**'");
  });

  it("explains why staging outside the repo root prevents tool-binary self-pollution", () => {
    const text = content.toLowerCase();
    const mentionsSelfPollution =
      text.includes("self-pollut") ||
      text.includes("its own embedded") ||
      text.includes("binary classifier");
    expect(mentionsSelfPollution).toBe(true);
  });
});

describe("SKILL.md — osv-cve authoritative for bun.lock dependency CVEs", () => {
  it("documents osv-scanner/osv-cve as the authoritative dependency-CVE source for Bun-lockfile repos", () => {
    const text = content.toLowerCase();
    expect(text).toContain("bun.lock");
    const hasAuthority =
      text.includes("authoritative") || text.includes("authority");
    expect(hasAuthority).toBe(true);
  });

  it("documents grype-cve as a narrow, non-independent subset rather than corroboration", () => {
    const text = content.toLowerCase();
    const hasSubset = text.includes("subset");
    const hasNotCorroboration =
      text.includes("not independent") ||
      text.includes("non-independent") ||
      text.includes("not corroborat");
    expect(hasSubset).toBe(true);
    expect(hasNotCorroboration).toBe(true);
  });

  it("explains the root cause: syft/grype only partially parse this org's bun.lock format", () => {
    const text = content.toLowerCase();
    const mentionsParsing =
      text.includes("partially parse") || text.includes("only partially");
    expect(mentionsParsing).toBe(true);
  });
});

describe("SKILL.md — Step 3.5a zizmor.yml suppression filter", () => {
  it("has a Step 3.5a subsection for suppressing zizmor findings covered by .github/zizmor.yml", () => {
    expect(content).toContain("3.5a");
    expect(content).toContain(".github/zizmor.yml");
  });

  it("is positioned between Step 3.5 and Step 4 (scoped to zizmor specifically)", () => {
    const start = content.indexOf("### 3.5a");
    const step35End = content.indexOf(
      "If the repo has no `.github/workflows/` directory",
    );
    const step4Start = content.indexOf("## Step 4:");
    expect(start).toBeGreaterThan(-1);
    expect(step35End).toBeGreaterThan(-1);
    expect(step4Start).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(step35End);
    expect(start).toBeLessThan(step4Start);
  });

  it("explains zizmor's own line-based ignore matching is unreliable due to line drift", () => {
    const text = content.toLowerCase();
    const hasDrift = text.includes("line drift") || text.includes("line-based");
    const hasUnreliable =
      text.includes("unreliable") || text.includes("fragile");
    expect(hasDrift).toBe(true);
    expect(hasUnreliable).toBe(true);
  });

  it("instructs skipping the filter entirely when .github/zizmor.yml does not exist", () => {
    const section = content.slice(
      content.indexOf("### 3.5a"),
      content.indexOf("## Step 4:"),
    );
    expect(section.toLowerCase()).toContain("does not exist");
    expect(section.toLowerCase()).toContain("skip");
  });

  it("documents parsing ignore entries into rule/file/line/stepName tuples", () => {
    const section = content.slice(
      content.indexOf("### 3.5a"),
      content.indexOf("## Step 4:"),
    );
    expect(section).toContain("stepName");
  });

  it("documents a small line tolerance for matching (e.g. ±5 lines)", () => {
    const section = content.slice(
      content.indexOf("### 3.5a"),
      content.indexOf("## Step 4:"),
    );
    expect(section.toLowerCase()).toContain("tolerance");
    expect(section).toContain("5");
  });

  it("documents re-resolving the ignore entry's line via the named step comment as a fallback match", () => {
    const section = content.slice(
      content.indexOf("### 3.5a"),
      content.indexOf("## Step 4:"),
    );
    expect(section.toLowerCase()).toContain("step name");
  });

  it("documents that a non-matching rule+file keeps the finding (not suppressed)", () => {
    const section = content.slice(
      content.indexOf("### 3.5a"),
      content.indexOf("## Step 4:"),
    );
    expect(section.toLowerCase()).toContain("not suppressed");
  });

  it("documents that suppressed findings are dropped before Step 6 and never recorded", () => {
    const section = content.slice(
      content.indexOf("### 3.5a"),
      content.indexOf("## Step 4:"),
    );
    const text = section.toLowerCase();
    expect(text).toContain("step 6");
    expect(text).toContain("never recorded");
  });

  it("references the live ignore-entry format from this repo's own .github/zizmor.yml", () => {
    const section = content.slice(
      content.indexOf("### 3.5a"),
      content.indexOf("## Step 4:"),
    );
    expect(section).toContain("auto-bump-chart.yml:178");
  });

  it("cross-references the zizmor suppression filter at the top of Step 6", () => {
    const step6Section = content.slice(
      content.indexOf("## Step 6:"),
      content.indexOf("## Step 7:"),
    );
    expect(step6Section.toLowerCase()).toContain("3.5a");
  });
});

describe("SKILL.md — requires --repo (PCR-3.3)", () => {
  it("documents --repo as required with a usage error", () => {
    expect(content).toContain("`--repo org/repo` — **required**");
    expect(content).toContain("Usage: /security-scan --repo org/repo");
    expect(content).toContain("Error: --repo is required.");
  });

  it("has no precheck/current-directory fallback", () => {
    expect(content).not.toContain("Precheck-driven");
    expect(content).not.toContain("git remote get-url origin");
    expect(content).toContain("No fallback to the current directory");
  });

  it("takes the system-cron id via --cron", () => {
    expect(content).toContain("`--cron ID`");
    expect(content).toContain("default `security-patrol`");
    expect(content).not.toContain("security-patrol-maintenance");
  });
});

describe("SKILL.md — store-only findings, no repo write path (PCR-3.3)", () => {
  it("never mentions security-report.md or a docs/ output", () => {
    expect(content).not.toContain("security-report.md");
    expect(content).not.toContain("docs/");
  });

  it("holds finding detail in PatrolFinding and hands off through the store", () => {
    expect(content).toContain("PatrolFinding");
    expect(content).toMatch(/hand-off to `\/security-fix` is the\s+store/);
    expect(content).toContain("writes **no finding to any repo path**");
  });

  it("keeps the result file outside the repo", () => {
    expect(content).toContain("mktemp -d");
    expect(content).toContain("security-result.json");
  });

  it("diffs via the recorder's prior and records one run with metrics", () => {
    expect(content).toContain("cron-run-recorder.ts");
    expect(content).toMatch(/cron-run-recorder\.ts"? prior/);
    expect(content).toMatch(/cron-run-recorder\.ts"? record/);
    expect(content).toContain('"metrics"');
  });

  it("--dry-run records nothing", () => {
    expect(content).toContain("`--dry-run` records nothing");
  });

  it("mentions the legacy state files only inside the one-time import step", () => {
    const start = content.indexOf("### One-time legacy import");
    const end = content.indexOf("\n---", start);
    expect(start).toBeGreaterThan(-1);
    const outside = content.slice(0, start) + content.slice(end);
    for (const file of [
      "state/security-patrol-ledger.json",
      "state/security-patrol-last-run.json",
    ]) {
      expect(content.slice(start, end)).toContain(file);
      expect(outside).not.toContain(file);
    }
    expect(outside).not.toContain("security-patrol-last-run");
  });
});

describe("SKILL.md — store classification with repo-namespaced fingerprints", () => {
  it("diffs against the task store via the recorder", () => {
    expect(content).toContain("--legacy-shape security-patrol-ledger");
  });

  it("classifies findings as new", () => {
    expect(content).toContain("New");
  });

  it("classifies findings as regressed", () => {
    expect(content).toContain("Regressed");
  });

  it("classifies findings as unchanged", () => {
    expect(content).toContain("Unchanged");
  });

  it("namespaces ledger keys / finding IDs by repo slug and ISO week", () => {
    // The repo-namespaced ID format that avoids entropy-fix's task-ID
    // collision bug: security-{rule}-{repo-slug}-{YYYY-Www}
    expect(content).toContain("security-{rule}-{repo-slug}-{YYYY-Www}");
  });

  it("explains the repo-namespacing rationale (multi-repo same-week collision)", () => {
    const hasRationale =
      content.toLowerCase().includes("collision") ||
      content.toLowerCase().includes("collide");
    expect(hasRationale).toBe(true);
  });

  it("documents repo-slug derivation (last path segment, lowercased)", () => {
    expect(content).toContain("repo-slug");
  });
});

describe("SKILL.md — suppressions (.shipwright/suppressions.yml)", () => {
  it("has a step applying suppressions before the finding-record step", () => {
    const step = content.indexOf("## Step 5.5: Apply Suppressions");
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeLessThan(
      content.indexOf("## Step 6: Finding-Record Shape"),
    );
  });

  it("reads .shipwright/suppressions.yml via the shared script", () => {
    expect(content).toContain(".shipwright/suppressions.yml");
    expect(content).toContain('suppressions.ts" --filter');
  });

  it("maps scanner rules to suppression rules", () => {
    expect(content).toContain("osv-cve");
    expect(content).toContain("`osv`");
    expect(content).toContain("`grype`");
    expect(content).toContain("`posture`");
  });

  it("drops suppressed findings before they are recorded", () => {
    expect(content).toContain("is never recorded (Step 8)");
  });

  it("prints the suppressed count in the summary", () => {
    expect(content).toContain("(suppressed: {N})");
  });

  it("reports expired entries as a count in the capped summary", () => {
    expect(content).toContain("Expired suppressions: {N}");
  });

  it("keeps the existing zizmor/.gitleaksignore handling", () => {
    expect(content).toContain("3.5a");
    expect(content).toContain(".gitleaksignore");
  });
});

describe("SKILL.md — capped final summary (CSM-2.7)", () => {
  it("caps the final summary at 3-5 lines and prints a summary only", () => {
    const section =
      content.match(/## Step \d+: Print Summary[\s\S]*?\n---/)?.[0] ?? "";
    expect(section).toContain("3-5 lines");
    expect(section).toContain("SECURITY SCAN COMPLETE");
    expect(section).toContain("Print a summary only");
    expect(section).not.toContain("━");
  });
});

describe("SKILL.md — Step 3.6 image-scan artifact (image-cve)", () => {
  const section = () =>
    content.slice(content.indexOf("### 3.6 "), content.indexOf("## Step 4:"));

  it("has a Step 3.6 between Step 3.5a and Step 4", () => {
    const start = content.indexOf("### 3.6 ");
    expect(start).toBeGreaterThan(content.indexOf("### 3.5a"));
    expect(start).toBeLessThan(content.indexOf("## Step 4:"));
  });

  it("reads the image-scan-report artifact of the latest successful image-scan.yml run", () => {
    expect(section()).toContain("image-scan-report");
    expect(section()).toContain("image-scan.yml");
    expect(section()).toContain("gh run list");
    expect(section()).toContain("gh run download");
    expect(section()).toContain("grype-<image>.json");
  });

  it("records only HIGH/CRITICAL fixable matches as image-cve", () => {
    const s = section();
    expect(s).toContain("image-cve");
    expect(s).toContain("vulnerability.fix.state");
    expect(s).toContain('"fixed"');
    expect(s).toContain("High");
    expect(s).toContain("Critical");
  });

  it("dedupes by CVE, package and image so each entry keeps a real package", () => {
    const s = section().toLowerCase();
    expect(s).toContain("deduped by cve, package and image");
    expect(s).not.toContain("deduped by cve and image");
    expect(s).toContain("same cve in two packages");
  });

  it("Step 5.5 treats each CVE + package + image entry as its own suppression candidate", () => {
    const step55 = content.slice(content.indexOf("| `image-cve` | `grype` |"));
    expect(step55).toContain("one per CVE + package + image");
  });

  it("downloads the artifact into a temp dir, never the repo", () => {
    expect(section()).toContain("$TOOLS_DIR");
    expect(section().toLowerCase()).toContain("never in the repo");
  });

  it("treats a missing artifact or permission failure as a skip, not a crash", () => {
    const s = section().toLowerCase();
    expect(s).toContain("tools_skipped");
    expect(s).toContain("inconclusive");
    expect(s).toContain("never abort");
  });

  it("resolves the image-cve record when its CVEs vanish, but not when the read was skipped (Step 7)", () => {
    const step7 = content.slice(
      content.indexOf("## Step 7:"),
      content.indexOf("## Step 8:"),
    );
    expect(step7).toContain("image-cve");
    expect(step7).toContain("all vanished");
    expect(step7).toContain("not when Step 3.6 was skipped");
  });

  it("lists image-cve in the Step 6 rule enum and Step 5.5 candidate table", () => {
    const step6 = content.slice(
      content.indexOf("## Step 6:"),
      content.indexOf("## Step 7:"),
    );
    expect(step6).toContain("image-cve");
    const step55 = content.slice(
      content.indexOf("## Step 5.5:"),
      content.indexOf("## Step 6:"),
    );
    expect(step55).toContain("image-cve");
  });

  it("keeps the Trivy note and points it at the image-scan flow", () => {
    const note = content.slice(
      content.indexOf("Trivy is deliberately excluded"),
      content.indexOf("## Setup: Parse Arguments"),
    );
    expect(note).toContain("GHSA-69fq-xp46-6x23");
    expect(note).toContain("image-scan");
  });
});

describe("SKILL.md — image-scan posture rules", () => {
  const step5 = () =>
    content.slice(
      content.indexOf("## Step 5: Tier 3"),
      content.indexOf("## Step 5.5:"),
    );

  it("defines the three posture rules in Step 5", () => {
    expect(step5()).toContain("posture-image-scan-missing");
    expect(step5()).toContain("posture-image-scan-stale");
    expect(step5()).toContain("posture-image-scan-grype-pin");
  });

  it("defines a 14-day staleness threshold and failed-run handling", () => {
    expect(step5()).toContain("14 days");
    expect(step5().toLowerCase()).toContain("failed");
  });

  it("compares the workflow's GRYPE_VERSION to the template pin", () => {
    expect(step5()).toContain("GRYPE_VERSION");
    expect(step5()).toContain("image-scan-workflow-template.md");
  });

  it("produces none of them for a repo that publishes no images", () => {
    const s = step5().toLowerCase();
    expect(s).toContain("publishes images");
    expect(s).toContain("publishes no images");
  });
});

describe("SKILL.md — Step 3.7 dependency-scan artifact (osv-cve)", () => {
  const section = () =>
    content.slice(content.indexOf("### 3.7 "), content.indexOf("## Step 4:"));

  it("sits between Step 3.6 and Step 4", () => {
    expect(content.indexOf("### 3.7 ")).toBeGreaterThan(
      content.indexOf("### 3.6 "),
    );
    expect(content.indexOf("### 3.7 ")).toBeLessThan(
      content.indexOf("## Step 4:"),
    );
  });

  it("reads the dependency-scan-report artifact of the latest successful run", () => {
    expect(section()).toContain("dependency-scan.yml");
    expect(section()).toContain("dependency-scan-report");
    expect(section()).toContain("osv-report.json");
    expect(section()).toContain("--status success");
  });

  it("records fixable High/Critical entries under the existing osv-cve rule and fingerprint", () => {
    const s = section();
    expect(s).toContain("`osv-cve`");
    expect(s).toContain("security-osv-cve-{repo-slug}-{YYYY-Www}");
    expect(s).toContain("fixed");
    expect(s).toContain("dedupe");
  });

  it("treats an unreadable source as a skip that resolves nothing", () => {
    const s = section();
    expect(s).toContain("tools_skipped");
    expect(s).toContain("inconclusive");
    expect(s).toContain("must\n   **not** resolve");
  });

  it("treats a repo with no dependency-scan.yml as a counted skip that keeps existing osv-cve findings", () => {
    const s = section();
    expect(s).not.toContain("Skip this step quietly");
    expect(s).toContain(
      "is **skipped, not empty**: count it in `tools_skipped`",
    );
    expect(s).toContain("`dependency-scan artifact: no workflow`");
    expect(s).toContain("keep every existing\n   `osv-cve` finding");
    const step7 = content.slice(
      content.indexOf("## Step 7"),
      content.indexOf("## Step 8"),
    );
    expect(step7).toContain(
      "including when the repo has no `dependency-scan.yml`",
    );
  });

  it("no longer lists osv-report.json as a transient file the skill writes itself", () => {
    expect(content).not.toContain("`gitleaks-report.json`, `osv-report.json`");
  });

  it("has no checkout osv-scanner scan: no download, no run, no exclusion plumbing", () => {
    expect(content).not.toContain("### 3.2 osv-scanner");
    expect(content).not.toContain("osv-scanner_linux_amd64");
    expect(content).not.toContain("google/osv-scanner/releases");
    expect(content).not.toContain("$TOOLS_DIR/osv-scanner");
    expect(content).not.toContain(".git/info/exclude");
  });

  it("makes the artifact reader the only osv-cve source", () => {
    expect(section()).toContain("**only** source of `osv-cve` findings");
  });
});

describe("SKILL.md — dependency-scan posture rules", () => {
  const step5 = () =>
    content.slice(
      content.indexOf("## Step 5: Tier 3"),
      content.indexOf("## Step 5.5:"),
    );

  it("waives posture-cve-scan-missing only through a verified met entry", () => {
    expect(step5()).toContain("posture-cve-scan-missing");
    expect(step5()).toContain(
      'scripts/dependency-scan-proof.ts" --repo "$REPO" --root "$PWD"',
    );
    expect(step5()).not.toContain("detectCveScanCi");
  });

  it("files and resolves nothing when the proof is unreadable", () => {
    expect(step5()).toContain("`unknown`");
    expect(step5()).toContain("do not resolve an existing one");
  });

  it("names the covering job in the summary and says its results are not read", () => {
    const step9 = content.slice(content.indexOf("## Step 9:"));
    expect(step9).toContain(
      "covered by job {job} in {workflow}; the patrol does not read its results",
    );
  });

  it("defines posture-cve-scan-stale with the 14-day image-scan window", () => {
    expect(step5()).toContain("posture-cve-scan-stale");
    expect(step5()).toContain("14 days");
  });

  it("applies only to repos with dependency manifests and notes inconclusive reads", () => {
    const s = step5().toLowerCase();
    expect(s).toContain("dependency manifests");
    expect(s).toContain("inconclusive");
  });

  it("lists both rules in the Step 6 enum", () => {
    const step6 = content.slice(
      content.indexOf("## Step 6:"),
      content.indexOf("## Step 7:"),
    );
    expect(step6).toContain("posture-cve-scan-missing");
    expect(step6).toContain("posture-cve-scan-stale");
  });
});

describe("SKILL.md — suppressions apply to artifact-sourced osv-cve", () => {
  const step55 = () =>
    content.slice(
      content.indexOf("## Step 5.5:"),
      content.indexOf("## Step 6:"),
    );

  it("names Step 3.7 as a candidate source with the osv cve + package keys", () => {
    expect(step55()).toContain("Step 3.7");
    expect(step55()).toContain("| `osv-cve` | `osv` | `cve`, `package` |");
    expect(step55()).toContain(
      "one `osv` suppression covers every lockfile entry",
    );
  });
});

describe("SKILL.md — security contract findings", () => {
  const RULES = [
    "posture-security-contract-missing",
    "posture-security-contract-incomplete",
  ];
  const recordShape = () => {
    const i = content.indexOf("## Step 6: Finding-Record Shape");
    return content.slice(i, content.indexOf("## Step 7", i));
  };
  const summary = () =>
    content.slice(content.indexOf("## Step 9: Print Summary"));

  for (const rule of RULES) {
    it(`lists ${rule} in the Step 5 rules and the Step 6 record shape`, () => {
      const step5 = content.slice(
        content.indexOf("## Step 5:"),
        content.indexOf("## Step 5.5"),
      );
      expect(step5).toContain(rule);
      expect(recordShape()).toContain(rule);
    });
  }

  it("keeps posture-security-md-missing unchanged", () => {
    expect(recordShape()).toContain("posture-security-md-missing");
  });

  it("states the starter is never written to the repo and invalid is treated as no contract", () => {
    expect(content).toMatch(/never written to the repo/);
    expect(content).toMatch(/invalid[\s\S]{0,200}treat it as no contract/);
  });

  it("lists skipped contract checks in the Step 9 summary", () => {
    expect(summary()).toMatch(/skipped checks/);
  });
});

describe("SKILL.md — SAST artifact ingestion (Step 3.8)", () => {
  const section = () => {
    const i = content.indexOf("### 3.8");
    return content.slice(i, content.indexOf("## Step 4", i));
  };

  it("documents Step 3.8 with artifact discovery and the ingest script", () => {
    expect(content).toContain("### 3.8 SAST artifact");
    expect(section()).toContain("gh run list");
    expect(section()).toContain("gh run download");
    expect(section()).toContain("sast-ingest.ts");
    expect(section()).toContain("SARIF");
  });

  it("pins the SAST run listing to the default branch", () => {
    expect(section()).toMatch(
      /gh run list[^\n]*--workflow "\$SAST_WORKFLOW" --branch "\$DEFAULT_BRANCH"/,
    );
  });

  it("states failure is a skip that resolves nothing", () => {
    expect(section()).toMatch(/Failure is a skip, never a crash/);
    expect(section()).toMatch(/must \*\*not\*\* resolve/);
  });

  it("documents the generic fallback, override and precision opt-in", () => {
    expect(section()).toContain("sast-unmapped");
    expect(section()).toContain("sast_class_overrides");
    expect(section()).toContain("precision_opt_in");
  });

  it("lists the SAST posture rules in Step 5 and the Step 6 record shape", () => {
    const step5 = content.slice(
      content.indexOf("## Step 5:"),
      content.indexOf("## Step 5.5"),
    );
    const shape = content.slice(
      content.indexOf("## Step 6: Finding-Record Shape"),
      content.indexOf("## Step 7"),
    );
    for (const rule of [
      "posture-sast-scan-missing",
      "posture-sast-scan-stale",
    ]) {
      expect(step5).toContain(rule);
      expect(shape).toContain(rule);
    }
    expect(shape).toContain("sast-finding");
  });

  it("uses the shared detector, not a second pattern", () => {
    expect(content).toContain("detectSastInCi");
    expect(content).toContain("sast-detect.ts");
  });

  it("counts the SAST artifact in the Step 9 summary", () => {
    const summary = content.slice(content.indexOf("## Step 9: Print Summary"));
    expect(summary).toContain("sast");
  });
});

describe("SKILL.md — SECURITY.md section checks", () => {
  it("requires the Security model and Not vulnerabilities sections", () => {
    const step5 = content
      .slice(content.indexOf("## Step 5:"), content.indexOf("## Step 5.5:"))
      .replace(/\s+/g, " ");
    const verify = step5.indexOf("If present, also verify");
    expect(verify).toBeGreaterThan(-1);
    const clause = step5.slice(verify);
    const sec = clause.indexOf("`## Security model` heading");
    const notVuln = clause.indexOf("`## Not vulnerabilities` heading");
    const missing = clause.indexOf(
      "if either is missing, record the same finding",
    );
    expect(sec).toBeGreaterThan(-1);
    expect(notVuln).toBeGreaterThan(sec);
    expect(missing).toBeGreaterThan(notVuln);
    expect(
      clause.indexOf("`rule: posture-security-md-missing`", missing),
    ).toBeGreaterThan(-1);
  });
});

describe("SKILL.md — Step 5.5 contract suppression mapping", () => {
  const step55 = () =>
    content.slice(
      content.indexOf("## Step 5.5:"),
      content.indexOf("## Step 6"),
    );

  it("maps access-control-* and sast-finding to the contract rule keyed on class and path", () => {
    const row = step55()
      .split("\n")
      .find((l) => l.includes("`access-control-*`"));
    expect(row).toBeDefined();
    expect(row).toContain("`sast-finding`");
    expect(row).toContain("| `contract` |");
    expect(row).toContain("`class`");
    expect(row).toContain("`path`");
  });

  it("makes Tier 2 access-control and SAST findings candidates, not pass-through", () => {
    const s = step55();
    const candidates = s.slice(
      s.indexOf("Build the candidate list"),
      s.indexOf("| Scanner rule"),
    );
    expect(candidates).toContain("access-control");
    expect(candidates).toContain("Step 3.8");
    const passThrough = s.slice(
      s.indexOf("Findings from rules with no suppression schema"),
    );
    expect(
      passThrough.slice(0, passThrough.indexOf("2. **Filter")),
    ).not.toContain("authn/authz");
  });
});

describe("SKILL.md — Step 3.7a grype/osv overlap", () => {
  const section = () =>
    content.slice(content.indexOf("### 3.7a "), content.indexOf("### 3.8 "));

  it("runs the overlap script and records grype-cve from the filtered report", () => {
    expect(section()).toContain("grype-osv-overlap.ts");
    expect(section()).toContain("grype-filtered.json");
  });

  it("never resolves a held record and leaves image-cve alone", () => {
    expect(section()).toContain("**Never mark it resolved.**");
    expect(section()).toContain("never `image-cve`");
  });

  it("moves held entries into this run's record, once each, across week rollovers", () => {
    const s = section().replace(/\s+/g, " ");
    expect(s).toContain(
      "If this run has a `grype-cve` record, append them to it, even when they come from an older week's fingerprint, and include them in its `count`",
    );
    expect(s).toContain("Add each CVE + package + version once");
    expect(s).toContain(
      "whose held entries moved here is no longer held: Step 7 resolves it",
    );
    expect(s).toContain("Otherwise the older record stays held");
  });

  it("Step 7 never resolves a record Step 3.7a holds", () => {
    const step7 = content.slice(
      content.indexOf("## Step 7:"),
      content.indexOf("## Step 8:"),
    );
    expect(step7.replace(/\s+/g, " ")).toContain(
      "never a `grype-cve` record Step 3.7a holds",
    );
  });

  it("Step 8.5 skips grype-cve while any entry is held, so its task stays open", () => {
    const step85 = content.slice(
      content.indexOf("## Step 8.5:"),
      content.indexOf("## Step 9:"),
    );
    const skipped = step85
      .slice(step85.indexOf("- `skipped`:"), step85.indexOf("```bash"))
      .replace(/\s+/g, " ");
    expect(skipped).toContain("Any entry held by Step 3.7a → `grype-cve`");
  });
});

describe("SKILL.md — scan report reads use default-branch runs only", () => {
  const sub = (start: string, end: string) => {
    const i = content.indexOf(start);
    return content.slice(i, content.indexOf(end, i));
  };
  const step36 = () => sub("### 3.6 ", "### 3.7 ");
  const step37 = () => sub("### 3.7 ", "### 3.7a ");
  const step5 = () => sub("## Step 5: Tier 3", "## Step 5.5:");

  it("Step 3.6 image-scan run lookup filters on the default branch", () => {
    expect(step36()).toMatch(
      /gh run list[^\n]*--workflow image-scan\.yml[^\n]*--branch "\$DEFAULT_BRANCH"/,
    );
    expect(step36()).toContain(
      'DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)',
    );
  });

  it("Step 3.7 dependency-scan run lookup filters on the default branch", () => {
    expect(step37()).toMatch(
      /gh run list[^\n]*--workflow dependency-scan\.yml[^\n]*--branch "\$DEFAULT_BRANCH"/,
    );
    expect(step37()).toContain(
      'DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)',
    );
  });

  it("Step 5 image-scan staleness lookup filters on the default branch", () => {
    expect(step5()).toMatch(
      /gh run list[^\n]*--workflow image-scan\.yml[^\n]*--branch "\$DEFAULT_BRANCH"/,
    );
  });

  it("Step 5 dependency-scan staleness lookup filters on the default branch", () => {
    expect(step5()).toMatch(
      /gh run list[^\n]*--workflow dependency-scan\.yml[^\n]*--branch "\$DEFAULT_BRANCH"/,
    );
  });

  it("Step 3.6 and 3.7 treat no successful default-branch run as a skip that resolves nothing", () => {
    for (const section of [step36(), step37()]) {
      expect(section).toContain("no successful default-branch run yet");
      expect(section).toMatch(/resolves no existing findings/);
    }
  });

  it("states an unresolved default branch is a skip or inconclusive, never an unfiltered run", () => {
    for (const section of [step36(), step37(), step5()]) {
      expect(section).toMatch(/cannot be resolved/);
      expect(section).toMatch(/never run unfiltered/);
    }
  });
});
