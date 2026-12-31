/**
 * duplication-fix content tests — CVG-1.3
 *
 * Verifies plugins/shipwright/skills/duplication-fix/SKILL.md (which absorbed
 * the former thin commands/duplication-fix.md wrapper) exists and documents the
 * required behavior:
 *   - Reads PatrolFinding rows from the store, acts only on ready_to_propose entries
 *     (never `tracking`)
 *   - Cross-checks .shipwright/suppressions.yml before queueing
 *   - Dedupes against pending/in-progress task-store tasks using the exact same
 *     query/filter mechanism entropy-fix already uses
 *   - Queued task titles carry a "Duplication:" prefix so the dedup filter can
 *     match them
 *   - Queued task descriptions include a strangler-fig (build -> coexist ->
 *     eliminate) execution plan broken into small PR-sized steps
 *   - hitl classification is a per-finding judgment call, not a blanket value
 *
 * Content-assertion only: existsSync/readFileSync, no I/O beyond local file
 * reads (mirrors entropy-fix's own
 * content coverage in plugin-absorption.content.test.ts).
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// plugins/shipwright/skills/duplication-fix/ → plugins/shipwright/
const pluginRoot = resolve(import.meta.dir, "..", "..");

function pluginPath(...parts: string[]): string {
  return join(pluginRoot, ...parts);
}

const skillPath = pluginPath("skills", "duplication-fix", "SKILL.md");

function readSkill(): string {
  return readFileSync(skillPath, "utf8");
}

// ── Files exist ──────────────────────────────────────────────────────────────

describe("duplication-fix — files exist", () => {
  it("skills/duplication-fix/SKILL.md exists", () => {
    expect(existsSync(skillPath)).toBe(true);
  });

  it("skill frontmatter carries the former command wrapper's argument-hint", () => {
    expect(readSkill()).toContain(
      'argument-hint: "--repo org/repo [--dry-run] [--pattern fingerprint]"',
    );
  });
});

// ── Reads the task store (not a report file), only ready_to_propose entries ────────────

describe("duplication-fix — reads PatrolFinding rows, ready_to_propose only", () => {
  it("reads findings from the store's PatrolFinding ledger", () => {
    expect(readSkill()).toContain("PatrolFinding");
  });

  it("mentions acting on ready_to_propose entries", () => {
    expect(readSkill()).toContain("ready_to_propose");
  });

  it("explicitly distinguishes ready_to_propose from tracking entries", () => {
    expect(readSkill()).toContain("tracking");
  });
});

// ── Cross-checks suppressions.yml before queueing ─────────────────

describe("duplication-fix — cross-checks suppressions.yml", () => {
  it("reads rule: duplication entries from .shipwright/suppressions.yml only", () => {
    const s = readSkill();
    expect(s).toContain(".shipwright/suppressions.yml");
    expect(s).toContain("rule: duplication");
    expect(s).not.toContain("duplication-decisions");
  });

  it("documents cross-checking it before queueing (not just reading it once)", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("cross-check");
  });

  it("mentions accepted debt / suppression as a reason to skip queueing", () => {
    const lower = readSkill().toLowerCase();
    expect(
      lower.includes("accepted as debt") || lower.includes("suppress"),
    ).toBe(true);
  });
});

// ── Dedup mechanism mirrors entropy-fix exactly ──────────────────────────────

describe("duplication-fix — dedup mechanism mirrors entropy-fix", () => {
  it("documents one GET /tasks query with a multi-value active status list", () => {
    expect(readSkill()).toContain(
      "/tasks?status=pending,in_progress,blocked,pr_open,approved&",
    );
  });

  it("narrows to this skill's task ids with idPrefix instead of local filtering", () => {
    const text = readSkill();
    expect(text).toContain("idPrefix=duplication-");
    expect(text).not.toContain('source == "shipwright"');
  });

  it("does not introduce a new task-store schema field", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("no new task-store schema");
  });
});

// ── Dedup query is pagination-safe (task-store /tasks pagination gap) ──────

describe("duplication-fix — dedup query is pagination-safe", () => {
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

// ── "Duplication:" title prefix ────────────────────────────────────────────

describe("duplication-fix — queued task titles use a 'Duplication:' prefix", () => {
  it('documents "Duplication:" as the task title prefix', () => {
    expect(readSkill()).toContain("Duplication:");
  });
});

// ── Strangler-fig execution plan ─────────────────────────────────────────────

describe("duplication-fix — strangler-fig execution plan", () => {
  it('mentions "strangler-fig" by name', () => {
    expect(readSkill().toLowerCase()).toContain("strangler-fig");
  });

  it("documents building the canonical path as a step", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("canonical");
  });

  it("documents a coexist phase where old and new call sites both pass tests", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("coexist");
  });

  it("documents eliminating old call sites as a final phase", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("eliminate");
  });

  it("documents breaking the migration into small, separate PRs (not one sweeping diff)", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("small");
    expect(lower.includes("separate pr") || lower.includes("pr-sized")).toBe(
      true,
    );
  });
});

// ── hitl classification is per-finding judgment ──────────────────────────────

describe("duplication-fix — per-finding hitl classification", () => {
  it('contains a "hitl" field in the task JSON section', () => {
    expect(readSkill()).toContain('"hitl"');
  });

  it("documents the single-clear-canonical-shape / existing-precedent path to auto", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("existing precedent");
  });

  it("documents multiple-plausible-shapes / crosses-service-boundary / >~5 call sites path to review or plan", () => {
    const lower = readSkill().toLowerCase();
    expect(lower.includes("multiple plausible")).toBe(true);
    expect(lower.includes("service") || lower.includes("repo boundar")).toBe(
      true,
    );
    expect(lower).toMatch(/five call sites|~5 call sites|5 call sites/);
  });

  it("does not impose a blanket true/false — documents this is a per-finding judgment call", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("judgment");
  });

  it("does not add a numeric backstop beyond the ~5 call site heuristic", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("no numeric backstop");
  });
});

// ── Constraints: queue-only, no PR creation, no code changes ────────────────

describe("duplication-fix — constraints", () => {
  it("documents that this skill queues tasks only (no PR creation)", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("no pr creation");
  });

  it("documents that it makes no direct code changes", () => {
    const lower = readSkill().toLowerCase();
    expect(lower.includes("no code changes")).toBe(true);
  });

  it("documents that it does not re-run duplication-scan itself", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("duplication-scan");
    expect(lower).toContain("does not re-run");
  });
});

// ── Cites the shared decisions-registry reference doc (DRU-1.1) ─────────────

describe("duplication-fix — cites the shared decisions-registry reference doc", () => {
  it("Step 3 cites references/decisions-registry.md", () => {
    expect(readSkill()).toContain("references/decisions-registry.md");
  });
});

// ── Former command wrapper (merged into the skill) ───────────────────────────

describe("duplication-fix — merged command wrapper", () => {
  it("frontmatter names the duplication-fix skill", () => {
    expect(readSkill()).toContain("name: duplication-fix");
  });

  it("requires --repo and prints a usage error without it", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("usage");
    expect(lower).toContain("--repo");
  });
});

// ── One task or a chain ──────────────────────────────────────────────────────

describe("duplication-fix — one task for a small fix, a chain for a large one", () => {
  it("builds the tasks with the duplication-tasks script, not by hand", () => {
    expect(readSkill()).toContain("/scripts/duplication-tasks.ts");
  });

  it("has the skill set the size, and the helper for a small fix", () => {
    const s = readSkill();
    expect(s).toContain('"size": "small | large"');
    expect(s).toContain('"helper"');
    expect(s).toContain("Always set `size`");
    expect(s).toMatch(/small.{0,40}one `fix` task/);
  });

  it("documents the chain order and its dependency edges", () => {
    expect(readSkill()).toMatch(/`build -> coexist-1\.\.N -> eliminate`/);
    expect(readSkill()).toContain("dependencies");
  });

  it("adds the pattern last, only when exact, with an empty baseline", () => {
    const s = readSkill();
    expect(s).toContain("proposed_pattern");
    expect(s).toContain("--init-baseline --no-defaults");
    expect(s).toContain("keys on a name alone is not exact");
    expect(s).toContain('"entries": []');
    expect(s).toContain("baseline is empty");
    expect(s).toContain("after all violations are gone");
    expect(s).toMatch(
      /before any call site moved.*flags every moved call site/s,
    );
  });

  it("does not make a missing pattern force review", () => {
    expect(readSkill()).toContain(
      "A missing `proposed_pattern` does not prevent auto",
    );
  });

  it("continues a chain that has a pattern step", () => {
    expect(readSkill()).toContain(
      "`pattern -> build -> coexist-1..N -> eliminate`",
    );
  });

  it("queues no task at all for a suppressed candidate", () => {
    expect(readSkill()).toMatch(
      /queues no task at all.{0,80}neither.{0,40}fix.{0,40}migration/s,
    );
  });

  it("tells the reviewer that rejecting means cancelling the whole chain", () => {
    expect(readSkill().toLowerCase()).toContain(
      "cancelling every task in the chain",
    );
  });

  it("keeps one chain per pattern and counts metrics per pattern", () => {
    const s = readSkill();
    expect(s).toContain("One task chain per pattern");
    expect(s).toContain("never bundle patterns");
    expect(s).toContain("count patterns, not tasks");
  });

  it("matches an active chain by id prefix, whatever the step suffix", () => {
    expect(readSkill()).toContain("duplication-{fp8}-{repo-slug}-");
  });
});

describe("duplication-fix — patrol task standard", () => {
  const flat = () => readSkill().replace(/\s+/g, " ");

  it("links the standard", () => {
    expect(flat()).toContain("references/patrol-task-standard.md");
  });

  it("drafts the judged fields the builder takes", () => {
    for (const field of [
      "verdict",
      "evidence",
      "risk",
      "recommendation",
      "patternRules",
    ])
      expect(readSkill()).toContain(`"${field}"`);
    expect(flat()).toContain("callers");
  });

  it("shows complexity and model on the built tasks", () => {
    expect(readSkill()).toContain('"complexity"');
    expect(readSkill()).toContain('"model"');
  });

  it("files a false alarm or weak rule for a person as one exempt task", () => {
    expect(flat()).toContain("`false alarm` or `rule weakness`");
    expect(flat()).toContain("one `exempt` task");
    expect(flat()).toContain("never `auto`");
  });
});
