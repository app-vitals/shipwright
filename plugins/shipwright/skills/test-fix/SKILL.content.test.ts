/**
 * test-fix content tests — pagination-safe dedup query (task-store /tasks
 * pagination gap).
 *
 * Step 4's dedup check queries `GET /tasks?state=open&repo=...`. task-store's
 * plain GET /tasks
 * path defaults to `limit=50` and signals truncation via `nextCursor`
 * (task-service.ts `list()`), but a consumer that doesn't raise the limit
 * and follow `nextCursor` to completion silently undercounts
 * once a repo has more than 50 active tasks — exactly the failure mode that
 * let three already-queued tasks slip past dedup on 2026-07-23.
 *
 * These tests assert Step 4 documents: an explicit high `limit=1000` on
 * the dedup query, and a guard that checks the response's `nextCursor`
 * and pages via `cursor` until `nextCursor` is null.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");

function readSkill(): string {
  return readFileSync(SKILL_MD_PATH, "utf8");
}

describe("test-fix — SKILL.md exists", () => {
  it("file exists", () => {
    expect(existsSync(SKILL_MD_PATH)).toBe(true);
  });
});

describe("test-fix — anti-gaming rejection rule for uncited line-coverage tasks", () => {
  it("requires a line-coverage task to cite the specific feature or genuine uncovered error path it maps to", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toContain("line-coverage");
    expect(lower).toMatch(
      /cite (the )?specific feature|cite.{0,60}error path/s,
    );
  });

  it("rejects or flags a citation-less line-coverage row instead of filing it as a normal task", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toMatch(/assertion-free filler/);
    expect(lower).toMatch(/(reject|flag)/);
  });

  it("names the gaming pattern of padding coverage without closing a real gap", () => {
    const lower = readSkill().toLowerCase();
    expect(lower).toMatch(/gam(e|ing)/);
  });
});

describe("test-fix — cites the shared decisions-registry reference doc (DRU-1.1)", () => {
  it("Step 4.5 cites references/decisions-registry.md", () => {
    expect(readSkill()).toContain("references/decisions-registry.md");
  });
});

describe("test-fix — Step 4 dedup query is pagination-safe", () => {
  it("reads every open task in one state=open query", () => {
    expect(readSkill()).toContain("state=open&repo=");
  });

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

describe("PLU-4.4 origin provenance", () => {
  it("files tasks with originKind skill and its own name as originRef", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"originKind": "skill"');
    expect(text).toContain('"originRef": "test-fix"');
  });

  it("still writes source unchanged", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"source": "test-fix"');
  });
});

describe("test-fix — nullable line_coverage_pct", () => {
  it("documents line_coverage_pct as nullable when unmeasured", () => {
    expect(readSkill()).toContain(
      "`line_coverage_pct` (nullable when unmeasured",
    );
  });
});

describe("SCM-8.2 cron origin override", () => {
  const read = () => readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");

  it("documents the internal --origin-cron <id> flag in Setup", () => {
    const text = read();
    expect(text).toContain("--origin-cron <id>");
  });

  it("stamps originKind cron and originRef = the passed id when --origin-cron is present", () => {
    const text = read();
    expect(text).toContain('"originKind": "cron"');
    expect(text).toContain('"originRef": "<origin-cron id>"');
  });

  it("keeps standalone values (skill / test-fix) when --origin-cron is absent", () => {
    const text = read();
    expect(text).toContain('"originKind": "skill"');
    expect(text).toContain('"originRef": "test-fix"');
    expect(text).toContain("without `--origin-cron`");
  });
});

describe("SKILL.md — layer-split coverage comparison criterion", () => {
  it("adds a before/after measured files/lines criterion to naming and CI-split tasks", () => {
    const text = readSkill();
    expect(text).toContain(
      "Layer-split / naming tasks carry a coverage comparison criterion",
    );
    expect(text).toContain(
      "before and after the change are compared; neither drops",
    );
    expect(text).toContain("references/coverage-output.md");
  });
});

describe("SKILL.md — branch-protection settings task is a human-only hitl task", () => {
  const text = readSkill();

  it("no longer routes branch protection to review", () => {
    expect(text).not.toContain("**(b) Branch protection changes**");
    expect(text).not.toContain(
      "confirm the required checks, then apply the branch protection change",
    );
  });

  it("files the settings task hitl: true, pending, with Human steps and no coding", () => {
    expect(text).toContain("Human-only branch-protection settings task");
    expect(text).toMatch(
      /`hitl: true`[^\n]*`status: "pending"`|`status: "pending"`[^\n]*`hitl: true`/,
    );
    expect(text).toContain("## Human steps");
    expect(text).toMatch(/no coding/i);
  });

  it("emits it only when first setting up or switching to the required CI check", () => {
    expect(text).toMatch(/first sets up, or switches to/i);
    expect(text).toMatch(
      /adding (later )?jobs to `CI`[^\n]*(none|no settings)/i,
    );
  });

  it("keeps never hitl: true for other dev tasks", () => {
    expect(text).toContain("Never `hitl: true` on a dev task");
    expect(text).toMatch(/other than the branch-protection settings task/i);
  });
});

describe("test-fix — hold rows that need a new test approach (scheduled runs)", () => {
  const section = (): string => {
    const s = readSkill();
    const start = s.indexOf("## Step 4.6");
    expect(start).toBeGreaterThan(-1);
    return s.slice(start, s.indexOf("## Step 5: Build Task JSON"));
  };

  it("applies only with --origin-cron; standalone runs never hold", () => {
    expect(section()).toMatch(/only when `--origin-cron` was passed/);
    expect(readSkill()).toMatch(/Standalone runs[^\n]*never hold/);
  });

  it("judges 'existing' against the default branch, not an unmerged proposal", () => {
    const s = section();
    expect(s).toContain("origin/main");
    expect(s).toMatch(/blueprint on the default branch/);
    expect(s).toMatch(/unmerged proposal does not count/);
  });

  it("holds new-layer rows and their dependents, files existing-pattern rows", () => {
    const s = section();
    expect(s).toMatch(/Hold new-approach rows/);
    expect(s).toMatch(/Hold dependents/);
    expect(s).toMatch(/queued\s+right away/);
  });

  it("files held rows on a later run without duplicates and adds no human hold", () => {
    const s = section();
    expect(s).toMatch(/Release on a later run/);
    expect(s).toMatch(/never filed twice/);
    expect(s).toMatch(/Add no human hold/);
    expect(s).toMatch(/is not a\s+new approach/);
  });

  it("reports held rows in the summary and as a held metric", () => {
    const s = readSkill();
    expect(s).toContain("HELD ");
    expect(s).toContain("Waiting (held until the proposal is on the default branch)");
    expect(s).toContain('"held": 0');
  });
});

describe("test-fix — review rule (d) retired", () => {
  it("no longer routes 'no precedent to mirror' rows to review", () => {
    const s = readSkill();
    expect(s).not.toContain("No precedent to mirror");
    expect(s).not.toContain("which fixture strategy should this use");
    expect(s).toMatch(/Rules \(a\)–\(c\)/);
    expect(s).not.toMatch(/Rules \(a\)–\(d\)/);
  });

  it("keeps the other review rules and the plan route", () => {
    const s = readSkill();
    expect(s).toContain("(a) CI workflow secret scan");
    expect(s).toContain("(c) M5");
    expect(s).toContain("**Route to plan**");
  });
});

describe("test-fix — priority is low, criticality tier lives in the description", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  it("writes priority low on every queued row", () => {
    expect(skill).toContain('"priority": "low"');
  });
  it("no longer writes the criticality tier into the priority field", () => {
    expect(skill).not.toMatch(/"priority": "<critical/);
  });
  it("carries the criticality tier in the description Criticality line", () => {
    expect(skill).toContain("Criticality: {tier}");
  });
  it("retains the tier derivation as description metadata", () => {
    expect(skill).toContain("### 5.1 Compute the Criticality Tier");
    expect(skill).toContain("**M2 rows** (Critical-path coverage) → `critical`");
  });
});

describe("test-fix — duplicate check counts every open task", () => {
  it("queries all open tasks for the repo, following nextCursor", () => {
    const text = readSkill();
    expect(text).toContain(
      "/tasks?state=open&repo={url-encoded-repo}&limit=1000",
    );
    expect(text).toMatch(/until `nextCursor` is `null`/);
  });

  it("no longer lists a partial set of open statuses", () => {
    expect(readSkill()).not.toMatch(
      /status=(pending|in_progress|blocked)[,&]|pending ?\/ ?in[_-]progress|pending \+ in_progress|(two|three) active statuses/,
    );
  });
});
