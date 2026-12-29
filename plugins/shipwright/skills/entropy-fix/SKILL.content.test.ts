/**
 * entropy-fix content tests — pagination-safe dedup query (task-store
 * /tasks pagination gap).
 *
 * Step 6q.1's dedup check queries `GET /tasks?status=pending&repo=...` and
 * `status=in_progress&repo=...` unbounded. task-store's plain GET /tasks
 * path defaults to `limit=50` and signals truncation via `nextCursor`
 * (task-service.ts `list()`), but a consumer that doesn't raise the limit
 * and follow `nextCursor` to completion silently undercounts
 * once a repo has more than 50 active tasks — exactly the failure mode that
 * let three already-queued tasks slip past dedup on 2026-07-23.
 *
 * These tests assert Step 6q.1 documents: an explicit high `limit=1000` on
 * both dedup queries, and a guard that checks the response's `nextCursor`
 * and pages via `cursor` until `nextCursor` is null.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");

function readSkill(): string {
  return readFileSync(SKILL_MD_PATH, "utf8");
}

describe("entropy-fix — SKILL.md exists", () => {
  it("file exists", () => {
    expect(existsSync(SKILL_MD_PATH)).toBe(true);
  });
});

describe("entropy-fix — Step 6q.1 dedup query is pagination-safe", () => {
  it("raises the dedup query limit well above the API's default page size", () => {
    expect(readSkill()).toContain("limit=1000");
  });

  it("documents checking the response's nextCursor field", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("nextcursor");
    expect(lower).toMatch(
      /check(ing)?.{0,40}nextcursor|nextcursor.{0,40}check/s,
    );
  });

  it("documents paging via cursor until nextCursor is null, with no offset paging", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("&cursor=");
    expect(lower).toContain("page");
    expect(lower).not.toContain("offset");
  });

  it("does not silently proceed with a partial result set", () => {
    const lower = readSkill().toLowerCase();
    expect(
      lower.includes("do not silently proceed") ||
        lower.includes("never silently proceed") ||
        lower.includes("without a partial"),
    ).toBe(true);
  });
});

describe("SKILL.md — honors suppressions (.shipwright/suppressions.yml)", () => {
  const content = readSkill();

  it("re-checks suppressions between filtering and dry-run/dedup", () => {
    const step = content.indexOf("## Step 3.5: Re-check Suppressions");
    expect(step).toBeGreaterThan(
      content.indexOf("## Step 3: Filter and Group Findings"),
    );
    expect(step).toBeLessThan(content.indexOf("## Step 4: Dry-Run Output"));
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

  it("matches on file and symbol with rule entropy", () => {
    expect(content).toContain('{rule: "entropy", file, symbol');
  });
});

describe("PCR-3.1 origin provenance", () => {
  it("stamps follow-on tasks originKind cron, originRef entropy-patrol and repo", () => {
    const text = readSkill();
    expect(text).toContain('"originKind": "cron"');
    expect(text).toContain('"originRef": "entropy-patrol"');
    expect(text).not.toContain('"originKind": "skill"');
    expect(text).toMatch(/"repo": "<repo/);
  });

  it("still writes source unchanged", () => {
    expect(readSkill()).toContain('"source": "entropy-fix"');
  });
});

describe("PCR-3.1 — required --repo", () => {
  it("prints a usage error when --repo is missing, in Setup", () => {
    const text = readSkill();
    const setup = text.indexOf("## Setup: Parse Arguments");
    const usage = text.indexOf(
      "Usage: /shipwright:entropy-fix --repo org/repo",
    );
    expect(setup).toBeGreaterThan(-1);
    expect(usage).toBeGreaterThan(setup);
    expect(usage).toBeLessThan(text.indexOf("## Step 1:"));
    expect(text).toContain("stop without");
  });

  it("does not detect the repo from git remotes or read entropy-report.md", () => {
    const text = readSkill();
    expect(text).not.toContain("git remote get-url origin");
    expect(text).not.toContain("entropy-report.md");
  });
});

describe("PCR-3.1 — no legacy state file outside the one-time import", () => {
  it("names the legacy ledger only inside the record/import step", () => {
    const text = readSkill();
    const start = text.indexOf("## Step 7: Record the run");
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf("\n---", start);
    const outside = text.slice(0, start) + text.slice(end);
    expect(outside).not.toContain("entropy-patrol-last-run");
    const inside = text.slice(start, end);
    expect(inside).toContain("state/entropy-patrol-last-run.json");
    expect(inside).toContain("--legacy-shape entropy-patrol-last-run");
    expect(inside).toContain("cron-run-recorder.ts");
  });
});

describe("PCR-3.1 — three-way routing (auto / review / plan)", () => {
  it("documents the three routes with their task shapes", () => {
    const text = readSkill();
    expect(text).toContain("### 6.1 Route each finding group");
    for (const route of ["**auto**", "**review**", "**plan**"]) {
      expect(text).toContain(route);
    }
    expect(text).toContain("needs-review:");
    expect(text).toContain('"kind": "prd"');
    expect(text).toContain("docs/task-store.md");
    expect(text).toContain("Finding routing");
  });

  it("maps per-finding HITL criteria to review and multi-PR/architectural to plan", () => {
    const text = readSkill();
    expect(text).toMatch(/per-finding.{0,400}review/s);
    expect(text).toMatch(/multi-PR|more than one PR/);
    expect(text).toMatch(/architectural/);
  });

  it("never creates a dev task with hitl: true; only the plan route uses it", () => {
    const text = readSkill();
    for (const m of text.matchAll(/"hitl":\s*true/g)) {
      const block = text.slice(text.lastIndexOf("```json", m.index), m.index);
      expect(block).toContain('"kind": "prd"');
    }
    for (const m of text.matchAll(/hitl:\s*true/g)) {
      const around = text.slice(Math.max(0, m.index - 300), m.index + 300);
      expect(around).toContain("plan");
    }
    expect(text.toLowerCase()).toContain("never `hitl: true` on a dev task");
  });

  it("dedups against blocked review tasks too, in one multi-value status query", () => {
    const text = readSkill();
    expect(text).toContain("status=pending,in_progress,blocked");
    expect(text).not.toContain("for status in");
  });

  it("records separate auto, review and plan metrics", () => {
    const text = readSkill();
    expect(text).toMatch(/"auto":/);
    expect(text).toMatch(/"review":/);
    expect(text).toMatch(/"plan":/);
    expect(text).toContain("cron-run-recorder.ts");
  });

  it("--dry-run records no run and writes no tasks", () => {
    const dry =
      readSkill().match(/`--dry-run`[^\n]*(\n {2}[^\n]*)*/)?.[0] ?? "";
    expect(dry).toMatch(/no run/i);
    expect(dry).toMatch(/task store/i);
  });
});

describe("RDY-3.1 — built-in tooling baseline routing", () => {
  it("routes config as auto, and hooks, CI wiring and stricter mode as plan", () => {
    const c = readSkill();
    expect(c).toContain("Built-in tooling baseline findings");
    expect(c).toMatch(/\*\*auto\*\* — adding a config that matches the detected toolchain/);
    expect(c).toMatch(
      /\*\*plan\*\* — anything that may add a blocking check: adding the pre-commit standard below, wiring\s+lint\/type-check commands into CI, or turning on a stricter mode/,
    );
  });

  it("describes the Lefthook pre-commit standard", () => {
    const c = readSkill();
    expect(c).toContain("`tooling_pre_commit` planning task prescribes one pre-commit standard");
    expect(c).toMatch(/\*\*Tool:\*\* Lefthook/);
    expect(c).toMatch(/format and lint on staged files/);
    expect(c).toMatch(/secret scan on staged changes/);
    expect(c).toMatch(/\*\*No network calls\*\*/);
    expect(c).toMatch(/Pre-push type check recommended/);
    expect(c).toMatch(/Tests stay in CI/);
    expect(c).toMatch(/\*\*CI parity:\*\*/);
    expect(c).toMatch(/Every check a hook runs must also run in\s+CI/);
    expect(c).toMatch(/adds any missing CI step/);
    expect(c).not.toMatch(/adding pre-commit hooks,/);
  });

  it("keeps tooling findings out of the principles lookup", () => {
    const c = readSkill();
    expect(c).toContain("skip the `**PR-worthy:**`");
  });

  it("dedups so a re-run queues no duplicates", () => {
    expect(readSkill()).toContain("queues no duplicates");
  });
});

describe("SKILL.md — task branch is derived from the task id", () => {
  it("uses fix/{task-id-lowercased} so branches never repeat across repos or weeks", () => {
    expect(readSkill()).toContain('"branch": "fix/{task-id-lowercased}"');
  });

  it("no longer uses the colliding description-based branch template", () => {
    expect(readSkill()).not.toContain("fix/entropy-{rule-id}-{short-description}");
  });
});

describe("entropy-fix — queued tasks carry priority low", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  it("sets priority low in the task template", () => {
    expect(skill).toContain('"priority": "low"');
  });
});

describe("entropy-fix SKILL.md — pattern findings and baseline metrics", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  const step7 = skill.slice(skill.indexOf("## Step 7: Record the run"));

  it("Step 7 copies the flat pattern baseline metrics into the run record", () => {
    expect(step7).toContain("`patternMetrics`");
    expect(step7).toContain("`patternBaseline.{id}`");
    expect(step7).toContain("`patternBaselineTotal`");
    expect(step7).toContain("Never nest an object in `metrics`");
    expect(skill).not.toContain("patternBaselines");
  });

  it("Step 3 keeps pattern findings instead of dropping them", () => {
    const step3 = skill.slice(
      skill.indexOf("## Step 3: Filter and Group Findings"),
      skill.indexOf("## Step 3.5"),
    );
    expect(step3).toContain("every `pattern:*` finding");
  });

  it("Step 6.1 routes pattern findings by their stamped route", () => {
    const step61 = skill.slice(
      skill.indexOf("### 6.1 Route each finding group"),
      skill.indexOf("### 6.2 Dedup Check"),
    );
    expect(step61).toContain("**Pattern findings**");
    expect(step61).toContain("`auto` → **auto**");
    expect(step61).toContain("`review` (the default) →\n**review**");
    expect(step61).toContain("`hitl` → **plan**");
    expect(step61).toContain("`pattern-{id}`");
  });

  it("Step 6.1 maps namespaced pattern ids to slash-free task ids and dedup keys", () => {
    const step61 = skill.slice(
      skill.indexOf("### 6.1 Route each finding group"),
      skill.indexOf("### 6.2 Dedup Check"),
    );
    expect(step61).toContain("every `/` in the id\nalso replaced by `-`");
    expect(step61).toContain(
      "`pattern:shipwright/layering`\nbecomes `pattern-shipwright-layering`",
    );
    expect(step61).toContain("In the 6.2 dedup set, map each rule group's id the same");
  });
});

describe("entropy-fix SKILL.md — pattern fix tasks shrink the baseline", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  const section = (from: string, to: string) =>
    skill.slice(skill.indexOf(from), skill.indexOf(to));
  const step61 = section(
    "### 6.1 Route each finding group",
    "### 6.2 Dedup Check",
  );
  const step64 = section("### 6.4 Build Task JSON", "### 6.5 Write and Append");

  it("builds pattern task objects with pattern-tasks.ts, never by hand", () => {
    expect(step61).toContain('scripts/pattern-tasks.ts"');
    expect(step61).toContain("not by hand");
    expect(step64).toContain('scripts/pattern-tasks.ts"');
    expect(step64).toContain("--repo");
    expect(step64).toContain("--active");
  });

  it("requires fixed entries removed from the baseline in the same PR", () => {
    expect(step61).toContain("`acceptanceCriteria`");
    expect(step61).toMatch(/removing the fixed entries from the\s+baseline/);
    expect(step61).toMatch(/in the same PR/);
    expect(step61).toMatch(/stale entry fails the gate/);
  });

  it("does not drop a stale-only pattern finding as already fixed", () => {
    expect(step61).toMatch(/stale entry is itself an open\s+item/);
  });

  it("--dry-run runs the planner without --active", () => {
    const step4 = section("## Step 4: Dry-Run Output", "## Step 5: Cap Check");
    expect(step4).toContain("pattern-tasks.ts");
    expect(step4).toMatch(/without\s+`--active`/);
  });
});

describe("entropy-fix SKILL.md — judged candidates", () => {
  const skill = readSkill();
  const section = (from: string, to: string) =>
    skill.slice(skill.indexOf(from), skill.indexOf(to));
  const step61 = section(
    "### 6.1 Route each finding group",
    "### 6.2 Dedup Check",
  );

  it("queues only candidates with a verdict, one task per route", () => {
    expect(step61).toContain("**candidate pattern's**");
    expect(step61).toContain("`pattern:{id}.plan`");
    expect(step61).toContain("Never queue a candidate that has no verdict");
  });

  it("routes access, feature and blocking changes to planning, over any other rule", () => {
    const rule = step61.slice(
      step61.indexOf("**Planning-only changes.**"),
      step61.indexOf("- **auto** —"),
    );
    expect(rule).toMatch(/Whatever the criteria below say/);
    expect(rule).toMatch(/who can access what/);
    expect(rule).toMatch(/new feature/);
    expect(rule).toMatch(/blocking check or block pull requests\s+or other work/);
  });

  it("says how to resolve a finding in hand-built task text", () => {
    expect(
      section("### 6.4 Build Task JSON", "### 6.5 Write and Append"),
    ).toMatch(
      /fixing it, improving the rule or, as a last resort, an exemption a person approves/,
    );
  });

  it("lists the dismissed candidates in every report and in the run record", () => {
    expect(section("### 6.6 Print Summary", "## Step 7")).toContain(
      "{each line of `candidates.report`, unchanged}",
    );
    expect(section("## Step 3: Filter", "## Step 3.5")).toMatch(
      /Print the dismissed candidates too/,
    );
    expect(section("## Step 4: Dry-Run", "## Step 5")).toMatch(
      /print the dismissed candidates/,
    );
    expect(skill.slice(skill.indexOf("## Step 7"))).toContain(
      '"machineState": {"dismissedCandidates": <candidates.report>}',
    );
  });
});
