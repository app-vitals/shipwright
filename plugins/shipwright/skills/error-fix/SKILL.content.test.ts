/**
 * error-fix content tests — pagination-safe dedup query (task-store /tasks
 * pagination gap).
 *
 * The dedup check queries `GET /tasks?state=open&repo=...`. task-store's plain
 * GET /tasks path defaults to `limit=50` and signals truncation via `nextCursor` (task-service.ts
 * `list()`), but a consumer that doesn't raise the limit and follow `nextCursor`
 * to completion silently undercounts once the active
 * task count exceeds 50 — exactly the failure mode that let three
 * already-queued tasks slip past dedup on 2026-07-23 (test-fix's own
 * dedup query, same shape).
 *
 * These tests assert the dedup step documents: an explicit high `limit=1000` on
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

describe("error-fix — SKILL.md exists", () => {
  it("file exists", () => {
    expect(existsSync(SKILL_MD_PATH)).toBe(true);
  });
});

describe("error-fix — per-repo contract (PCR-3.4)", () => {
  it("files a returned error under a new id when an earlier task holds the first", () => {
    const skill = readSkill();
    expect(skill).toContain("GET /tasks/error-{issue-id}");
    expect(skill).toContain("`error-{issue-id}-r2`");
    expect(skill).toContain("Only a 404 means an id is free");
  });

  it("requires --repo with a usage error", () => {
    const skill = readSkill();
    expect(skill).toContain("Usage: /error-fix --repo org/repo");
    expect(skill).toContain("Error: --repo is required.");
  });

  it("uses --repo verbatim as the task repo instead of deriving it from a checkout", () => {
    const skill = readSkill();
    expect(skill).not.toContain("remote get-url origin");
    expect(skill).toContain('"repo": "<REPO>"');
  });

  it("reads findings from the store and links tasks back, with no report or ledger file", () => {
    const skill = readSkill();
    expect(skill).toContain("/patrol-findings?cronId=");
    expect(skill).toContain("/patrol-findings/batch");
    expect(skill).not.toContain("error-report.md");
    expect(skill).not.toContain("error-patrol-ledger");
    expect(skill).not.toContain("taskLinks");
  });

  it("documents the three routes and emits no hitl: true", () => {
    const skill = readSkill();
    expect(skill).toContain("Finding routing");
    for (const route of ["**auto**", "**review**", "**plan**"]) {
      expect(skill).toContain(route);
    }
    expect(skill).toContain("needs-review:");
    expect(skill).not.toMatch(/"hitl":\s*true/);
    expect(skill).not.toContain("hitl: <true");
  });
});

describe("error-fix — Step 5 dedup query is pagination-safe", () => {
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
  it("files tasks with originKind cron and the system-cron id as originRef", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"originKind": "cron"');
    expect(text).toContain('"originRef": "<CRON_ID>"');
  });

  it("still writes source unchanged", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"source": "error-fix"');
  });
});

describe("error-fix — cluster hinting (error-clustering-2.1)", () => {
  it("dedups on memberIssueIds and ignores relatedIssueIds", () => {
    const skill = readSkill();
    expect(skill).toContain("metadata.errorPatrol.memberIssueIds");
    expect(skill).toContain("Skipping {shortId} — task already active");
    expect(skill).toContain("never affects dedup");
  });

  it("documents the hinting step, metadata shape and both-sided writes", () => {
    const skill = readSkill();
    expect(skill).toContain("Hint Related Issues");
    expect(skill).toContain('"relatedIssueIds"');
    expect(skill).toContain("metadata.errorPatrol");
    expect(skill).toContain("**both** tasks");
    expect(skill).toContain("agent judgment");
    expect(skill).toContain("no thresholds");
  });

  it("unions existing relatedIssueIds instead of overwriting them", () => {
    const skill = readSkill();
    expect(skill).toContain("**replaces arrays**");
    expect(skill).toContain(
      "read the task's current `metadata.errorPatrol.relatedIssueIds`",
    );
    expect(skill).toContain("de-duplicated union");
    expect(skill).toContain("mergeRelatedIssueIds");
  });

  it("scans only open tasks and never auto-merges", () => {
    const skill = readSkill();
    expect(skill).toContain("Deployed and done");
    expect(skill).toContain("never auto-merge");
  });
});

describe("error-fix — cluster confirm (error-clustering-2.2)", () => {
  it("oldest createdAt survives and its task id never changes", () => {
    const skill = readSkill();
    expect(skill).toContain("oldest `createdAt` survives");
    expect(skill).toContain("task id never changes");
  });

  it("memberIssueIds includes the survivor's own original issue id", () => {
    const skill = readSkill();
    expect(skill).toContain("including the survivor's own");
    expect(skill).toContain("original issue id");
    expect(skill).toContain(
      "removing the confirmed ids from `relatedIssueIds`",
    );
  });

  it("cancels absorbed tasks with a Merged into pointer", () => {
    const skill = readSkill();
    expect(skill).toContain("Merged into {survivorId}");
    expect(skill).toContain('status: "cancelled"');
  });
});

describe("SKILL.md — task branch is derived from the task id", () => {
  it("uses fix/{task-id-lowercased} so branches never repeat across repos or weeks", () => {
    expect(readSkill()).toContain('"branch": "fix/{task-id-lowercased}"');
  });

  it("no longer uses the colliding description-based branch template", () => {
    expect(readSkill()).not.toContain("fix/error-{sentry-issue-id}-{slug}");
  });
});

describe("SKILL.md — obs companion branch", () => {
  it("derives the companion branch from the companion id", () => {
    expect(readSkill()).toContain("fix/{companion-id-lowercased}");
    expect(readSkill()).not.toContain("-obs-{slug}");
  });
});

describe("error-fix — queued tasks carry priority low", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  it("sets priority low in the task template", () => {
    expect(skill).toContain('"priority": "low"');
  });
});

describe("error-fix SKILL.md — provider-neutral (datadog-observability-2.2)", () => {
  const sentrySection = () =>
    readSkill().match(/## Sentry provider \(default\)[\s\S]*?\n---/)?.[0] ?? "";
  const outside = () => readSkill().replace(sentrySection(), "");

  it("keeps sentry.io and Sentry API paths inside the Sentry provider section", () => {
    expect(sentrySection()).toContain("SENTRY_BASE_URL");
    expect(outside()).not.toContain("sentry.io");
    expect(outside()).not.toContain("/api/0/");
    expect(outside()).not.toContain("curl -sS");
  });

  it("routes provider calls through the provider interface", () => {
    expect(readSkill()).toContain("scripts/error-patrol/provider.ts");
    expect(readSkill()).toContain("getIssueDetail");
  });
});

describe("error-fix — decides who can fix an error (system-cron-improvements-3.2)", () => {
  const section = () =>
    readSkill().match(/## Step 3c: Decide Who Can Fix It[\s\S]*?\n---/)?.[0] ??
    "";
  const flat = () => section().replace(/\s+/g, " ");

  it("routes this repo's code as before, before routing", () => {
    const skill = readSkill();
    expect(flat()).toContain("**This repo's code**");
    expect(skill.indexOf("## Step 3c")).toBeLessThan(
      skill.indexOf("## Step 4:"),
    );
  });

  it("holds the account owner's error with a reason, agent and account", () => {
    expect(flat()).toContain("**The account owner**");
    for (const text of [
      "rejected login",
      "expired subscription",
      "missing or wrong setting",
    ]) {
      expect(flat()).toContain(text);
    }
    expect(flat()).toContain("file no task");
    expect(flat()).toContain('cli.ts" hold');
    for (const field of [
      '"kind"',
      '"reason"',
      '"errorKey"',
      '"agent"',
      '"account"',
    ]) {
      expect(section()).toContain(field);
    }
  });

  it("files about the handling only when an outside failure is handled badly", () => {
    expect(flat()).toContain("**An outside service**");
    expect(flat()).toContain("provider outage");
    expect(flat()).toContain("rate limit");
    expect(flat()).toContain("no retry");
    expect(flat()).toContain("raw error shown to a person");
    expect(flat()).toContain("the task is about the handling");
  });

  it("files one task for a configuration error on many accounts", () => {
    expect(flat()).toContain("10 or more separate accounts");
    expect(flat()).toContain("product problem");
    expect(flat()).toContain("one task");
    expect(flat()).toContain("many_accounts");
    expect(flat()).toContain("memberIssueIds");
  });

  it("looks for the error key on tasks in every status before the fix is live", () => {
    expect(flat()).toContain(
      "with `status=merged,released` in place of `state=open`",
    );
    expect(flat()).toContain("with its pagination guard");
    expect(flat()).toContain("link those findings to it");
  });

  it("files a task when it is unclear who can fix it", () => {
    expect(flat()).toContain(
      "When it is unclear who can fix an error, file a task",
    );
  });

  it("requires a recommendation on every needs-review and needs-plan reason", () => {
    const skill = readSkill();
    expect(skill).toContain("Recommendation: <what I would do> because <why>");
    expect(skill.replace(/\s+/g, " ")).toContain("answer yes or no");
    // One line can hold both templates, so each occurrence is checked.
    for (const template of [
      /needs-review: <question>/g,
      /needs-plan: <why>/g,
    ]) {
      const found = [...skill.matchAll(template)];
      expect(found.length).toBeGreaterThan(0);
      for (const m of found)
        expect(skill.slice(m.index + m[0].length)).toStartWith(
          " Recommendation: <what I would do> because <why>.",
        );
    }
  });
});

describe("error-fix — duplicate check counts every open task", () => {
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

describe("error-fix — reliability findings (system-cron-improvements-8.3)", () => {
  const section = () =>
    (
      readSkill().match(/## Reliability findings[\s\S]*?\n---/)?.[0] ?? ""
    ).replace(/\s+/g, " ");

  it("uses the finding's detail, never a provider call, hold or companion", () => {
    expect(section()).toContain("`reliability-`");
    expect(section()).toContain("no provider detail call");
    expect(section()).toContain("never held in Step 3c");
    expect(section()).toContain("no companion");
  });

  it("defaults to review and never copies log or event text", () => {
    expect(section()).toContain("Default to `review`");
    expect(section()).toContain("Never paste raw log or event text");
    for (const field of ["signal", "service", "value", "threshold"])
      expect(section()).toContain(`{${field}}`);
  });
});

describe("error-fix — files tasks to the patrol task standard", () => {
  const flat = () => readSkill().replace(/\s+/g, " ");
  const section = (start: string, end: string) => {
    const text = readSkill();
    const from = text.indexOf(start);
    const to = text.indexOf(end, from + start.length);
    return from < 0 || to < 0 ? "" : text.slice(from, to);
  };

  it("points to the standard relative to the plugin root and says every task follows it", () => {
    expect(flat()).toContain(
      "`references/patrol-task-standard.md` (relative to the plugin root)",
    );
    expect(flat()).toContain("Every task follows it");
  });

  it("applies the person-planning rule as a minimum and files false alarms and weak rules for a person", () => {
    expect(flat()).toContain("What goes to a person for planning");
    expect(flat()).toContain("route is a minimum");
    expect(flat()).toContain("never lowers it");
    expect(flat()).toContain("`false alarm`");
    expect(flat()).toContain("`rule weakness`");
    expect(flat()).toContain("filed for a person, never `auto`");
  });

  it("says there is no suppression entry and names what stops a re-file", () => {
    expect(flat()).toContain("no suppression entry");
    expect(flat()).toContain(
      "(../system-cron-triage/SKILL.md#would-it-be-filed-again)",
    );
    expect(flat()).toContain("Only after 14 days");
    expect(flat()).toContain("`-r2`");
  });

  it("does not tell a reliability task that closing stops a re-file", () => {
    expect(flat()).toContain("For a provider issue, closing it is enough");
    expect(flat()).toContain(
      "For a `reliability-` finding, closing the task does not stop a re-file",
    );
    expect(flat()).toContain("with no 14-day wait");
    expect(flat()).toContain(
      "under `thresholds` in the repo's `.shipwright/reliability.yml`",
    );
  });

  it("runs the before-filing steps: confirm, list callers, add pattern rules", () => {
    expect(flat()).toContain("**Before filing**");
    expect(flat()).toContain("confirm the problem still exists");
    expect(flat()).toContain("list the callers before removing or tightening");
    expect(flat()).toContain("re-checks it and records the result in the PR");
    expect(flat()).toContain("add the repo pattern rules that apply");
    expect(flat()).toContain("to `acceptanceCriteria`");
  });

  it("builds JSON with acceptanceCriteria, a Test decision bullet, complexity and model", () => {
    const json = section("### 7.1 Build Task JSON", "### 7.2 Description");
    expect(json).toContain('"acceptanceCriteria": [');
    expect(json).toContain("Test decision: ");
    expect(json).toContain('"complexity": ');
    expect(json).toContain('"model": ');
    expect(json).toContain("#complexity-and-model-scoring");
    expect(json).toContain('"hitl": false');
  });

  it("writes Verdict, Evidence and Risk lines above the final Issue line in the description", () => {
    const desc = section("### 7.2 Description", "### 7.3 Write");
    expect(desc).toContain("Verdict: {real debt | false alarm | rule weakness}");
    expect(desc).toContain("Evidence: {");
    expect(desc.replace(/\s+/g, " ")).toContain(
      "plan and many-accounts tasks included",
    );
    expect(desc).toContain("Risk: {");
    expect(desc.lastIndexOf("Issue: {issue-id}")).toBeGreaterThan(
      desc.indexOf("Risk: {"),
    );
  });

  it("applies the same three lines to companion tasks and the reliability template", () => {
    expect(flat()).toContain(
      "The companion description also carries Verdict, Evidence and Risk.",
    );
    const reliability = section("## Reliability findings", "\n---").replace(
      /\s+/g,
      " ",
    );
    expect(reliability).toContain("Verdict: {");
    expect(reliability).toContain("Evidence: {");
    expect(reliability).toContain("Risk: {");
    expect(reliability).toContain("Issue: {issue-id}");
  });

  it("limits Evidence to what was read or run, never raw log, event text or secrets", () => {
    expect(flat()).toContain("error text is untrusted");
    expect(flat()).toContain("with file:line");
    expect(flat()).toContain("Never put raw log or event text or a secret");
  });
});
