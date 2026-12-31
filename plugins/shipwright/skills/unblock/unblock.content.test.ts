import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const UNBLOCK_MD_PATH = join(import.meta.dir, "SKILL.md");

let content: string;

beforeAll(() => {
  content = readFileSync(UNBLOCK_MD_PATH, "utf-8");
});

describe("unblock.md — frontmatter and interactive contract (HSR-2.5)", () => {
  it("has a description and argument-hint in frontmatter", () => {
    const frontmatterEnd = content.indexOf("---", 3);
    const frontmatter = content.slice(0, frontmatterEnd);
    expect(frontmatter).toContain("description:");
    expect(frontmatter).toContain("argument-hint:");
  });

  it("states the command runs interactively, not autonomously", () => {
    expect(content).toContain("This command runs interactively");
  });

  it("points to /shipwright:task-store for setup when env vars are missing", () => {
    expect(content).toContain("SHIPWRIGHT_TASK_STORE_URL");
    expect(content).toContain("SHIPWRIGHT_TASK_STORE_TOKEN");
    expect(content).toContain("/shipwright:task-store");
  });

  it("does not self-run as an autonomous shipwright-loop phase (no candidate-provider integration)", () => {
    const lower = content.toLowerCase();
    expect(lower).not.toContain("loop-orchestrator");
    expect(lower).not.toContain("candidate provider");
  });
});

describe("unblock.md — discovery (AC1)", () => {
  it("queries GET /tasks?state=blocked", () => {
    expect(content).toContain("/tasks?state=blocked");
  });

  it("queries GET /prs?blocked=true", () => {
    expect(content).toContain("/prs?blocked=true");
  });

  it("documents that an omitted repo filter discovers across all repos in the token's scope", () => {
    const lower = content.toLowerCase();
    expect(lower).toContain("repo");
    const hasScopeLanguage =
      lower.includes("token's scope") ||
      lower.includes("token scope") ||
      lower.includes("all repos");
    expect(hasScopeLanguage).toBe(true);
  });

  it("notes blockedBy is dependency-blocking context, distinct from escalation blockedReason", () => {
    expect(content).toContain("blockedBy");
    const lower = content.toLowerCase();
    expect(lower).toContain("dependency");
  });

  it("dedupes blocked PRs via a live GET /tasks?repo=&pr= lookup, not PullRequest.taskId", () => {
    expect(content).toMatch(/\/tasks\?repo=.*&pr=/);
    const lower = content.toLowerCase();
    expect(lower).toContain("do not dedupe on `pullrequest.taskid`");
  });

  it("documents that a PR can have multiple linked tasks and each is triaged once per match", () => {
    const lower = content.toLowerCase();
    expect(lower).toContain("more than one");
    expect(lower).toContain("bundle");
    expect(lower).toContain("not one collapsed item");
  });

  it("still treats a PR with zero linked tasks as a PR-only record", () => {
    const lower = content.toLowerCase();
    expect(lower).toContain("zero");
    expect(lower).toContain("pr-only record with no linked task");
  });

  it("triages a blocked PR whose linked tasks are not blocked as its own item via POST /prs/:id/unblock", () => {
    const start = content.indexOf("**none** of them is in `BLOCKED_TASKS`");
    expect(start).toBeGreaterThan(-1);
    const para = content.slice(start, content.indexOf("**Note on", start));
    expect(para).toContain("blocked-PR item");
    expect(para).toContain("`POST /prs/:id/unblock` (Step 6b)");
    expect(para).toContain("would return `409`");
  });

  it("a task-id target that is not blocked falls through to its blocked PR record", () => {
    const start = content.indexOf(
      "If its `status` is `blocked`, go straight to Step 5",
    );
    expect(start).toBeGreaterThan(-1);
    const para = content.slice(start, content.indexOf("**PR target", start));
    expect(para).toContain("`blocked: true`");
    expect(para).toContain("Step 6b");
    expect(para).toContain("is not blocked — nothing to triage");
  });

  it("Step 6 routes blocked-PR items to POST /prs/:id/unblock", () => {
    expect(content).toContain(
      "**blocked-PR item** (linked tasks, none blocked) →\n  `POST /prs/:id/unblock`",
    );
  });
});

describe("unblock.md — phase inference (AC2)", () => {
  const devTaskReasons = [
    "implementation_blocked_after_model_escalation",
    "requirements_not_met",
    "pr_creation_failed",
    "ci_max_retries_exhausted",
  ];
  const patchReasons = [
    "merge-conflict",
    "second-round disagreement",
    "structurally unfixable",
    "review-finding fix blocked",
    "CI-fix blocked",
  ];
  const mergeReasons = [
    "Post-merge CI failed",
    "Squash merge failed",
    "Merge blocked by branch protection",
  ];

  it("mentions every dev-task.md blockedReason pattern", () => {
    for (const reason of devTaskReasons) {
      expect(content).toContain(reason);
    }
  });

  it("mentions every patch.md blockedReason pattern", () => {
    for (const reason of patchReasons) {
      expect(content).toContain(reason);
    }
  });

  it("maps the main_red: blockedReason to the patch phase with confirm-main-green retry guidance", () => {
    const row = content
      .split("\n")
      .find((l) => l.startsWith("|") && l.includes("`main_red:`"));
    expect(row).toBeDefined();
    expect(row).toContain("**patch**");
    expect(content).toMatch(/confirm the base branch is\s+green again/);
    expect(content).toMatch(/refresh CI/);
  });

  it("maps external_ci: and ci_flaky: to the patch phase with retry guidance", () => {
    for (const prefix of ["`external_ci:`", "`ci_flaky:`"]) {
      const row = content
        .split("\n")
        .find((l) => l.startsWith("|") && l.includes(prefix));
      expect(row).toBeDefined();
      expect(row).toContain("**patch**");
    }
    expect(content).toMatch(/`external_ci:` and `ci_flaky:` blocks \(patch\)/);
    expect(content).toContain("`ci-retry:`");
  });

  it("mentions every merge.md blockedReason pattern", () => {
    for (const reason of mergeReasons) {
      expect(content).toContain(reason);
    }
  });

  it("mentions the recordSkip auto-block pattern (Auto-blocked after)", () => {
    expect(content).toContain("Auto-blocked after");
  });

  it("distinguishes the task-side skip-count spin-detection variant from the PR-side CI-failure-streak variant", () => {
    expect(content).toContain("consecutive skips");
    expect(content).toContain(
      "consecutive patch cycles hitting the same CI failure",
    );
    expect(content).toContain("consecutiveCiFailureCount");
    expect(content).toContain("skipCount");
  });

  it("notes POST /prs/:id/unblock resets the PR-side consecutiveCiFailureCount streak", () => {
    expect(content).toContain("POST /prs/:id/unblock");
    expect(content).toContain("resets the streak counter");
  });

  it("attributes dev-task reasons to the dev-task phase, patch reasons to patch, merge reasons to merge", () => {
    expect(content).toMatch(/dev-task/);
    expect(content).toMatch(/patch/);
    expect(content).toMatch(/\*\*merge\*\*/);
    expect(content).not.toContain("canary_blocked");
  });

  it("handles an unrecognized blockedReason as unknown origin phase rather than guessing", () => {
    const lower = content.toLowerCase();
    expect(lower).toContain("unknown");
  });
});

describe("unblock.md — retry logic (AC3)", () => {
  it("retries a task with a single POST /tasks/:id/unblock call and documents the optional `to` override", () => {
    expect(content).toMatch(/\/tasks\/\$TASK_ID\/unblock/);
    expect(content).toContain('"to"');
    expect(content).toContain("409");
  });

  it("retries a PR-only record with a single POST /prs/:id/unblock call", () => {
    expect(content).toMatch(/\/prs\/\$PR_ID\/unblock/);
  });

  it("has removed the hand-written pr_open PATCH branch, the PATCH /prs blocked:false retry, and the 6d skip/reset step", () => {
    expect(content).not.toMatch(/"status": "pr_open"/);
    expect(content).not.toMatch(/blocked.{0,5}: false/);
    expect(content).not.toContain("/skip/reset");
    expect(content).not.toContain("/tasks/$TASK_ID/release");
    expect(content).not.toContain("will re-block");
    expect(content).not.toContain("no dedicated reset");
  });

  it("makes no PATCH call against /prs in the retry path", () => {
    expect(content).not.toMatch(/PATCH[^\n]*\/prs\//);
    expect(content).not.toMatch(/-X PATCH[\s\S]{0,200}\/prs\//);
  });

  it("has exactly one unblock call per item type in the default retry examples", () => {
    expect(content.match(/\/tasks\/\$TASK_ID\/unblock"/g)?.length).toBe(2); // default + `to` override
    expect(content.match(/\/prs\/\$PR_ID\/unblock"/g)?.length).toBe(1);
  });
});

describe("unblock.md — redirect (AC5 workflow)", () => {
  it("describes editing description/acceptanceCriteria before retrying", () => {
    expect(content).toContain("description");
    expect(content).toContain("acceptanceCriteria");
    const lower = content.toLowerCase();
    expect(lower).toContain("redirect");
    expect(lower).toContain("retry");
  });
});

describe("unblock.md — abandon (AC4)", () => {
  it("sets status:cancelled on abandon", () => {
    expect(content).toMatch(/status.{0,20}cancelled/s);
  });

  it("preserves blockedReason as a historical note rather than clearing it", () => {
    const lower = content.toLowerCase();
    const hasPreserveLanguage =
      lower.includes("preserve") ||
      lower.includes("do not clear") ||
      lower.includes("historical note") ||
      lower.includes("not cleared");
    expect(hasPreserveLanguage).toBe(true);
  });
});

describe("unblock.md — edge cases", () => {
  it("prints a clean message and stops when no blocked items are found", () => {
    const lower = content.toLowerCase();
    const hasNothingLanguage =
      lower.includes("nothing to triage") || lower.includes("no blocked items");
    expect(hasNothingLanguage).toBe(true);
  });

  it("human choice menu offers retry, redirect, and abandon", () => {
    const lower = content.toLowerCase();
    expect(lower).toContain("retry");
    expect(lower).toContain("redirect");
    expect(lower).toContain("abandon");
  });
});

describe("unblock.md — concise presentation (CSM-2.4)", () => {
  const step5 = () =>
    content.slice(
      content.indexOf("## Step 5: Present Each Blocked Item"),
      content.indexOf("## Step 6: Act on the Human's Choice"),
    );

  it("presents one item at a time with a headline and at most 3 evidence bullets", () => {
    const s = step5();
    expect(s).toContain("one item at a time");
    expect(s).toContain("at most 3 bullets");
    expect(s).toContain("Never print more than 3 evidence");
  });

  it("links out for detail and fits one phone screen", () => {
    const s = step5();
    expect(s).toContain("Details:");
    expect(s).toContain("one phone screen");
  });

  it("puts numbered options last: 1 retry / 2 redirect / 3 abandon", () => {
    const s = step5();
    expect(s).toMatch(/1 retry[\s\S]*2 redirect[\s\S]*3 abandon/);
    expect(s).toContain("the ask **last**");
    expect(s.indexOf("Details:")).toBeLessThan(s.indexOf("1 retry"));
  });

  it("no longer prints the verbose banner field table", () => {
    const s = step5();
    expect(s).not.toContain("Blocked reason:");
    expect(s).not.toContain("━━━");
  });
});

describe("unblock.md — dispatch gate reason (review-dispatch-gate-4.4)", () => {
  it("lists the dispatch gate as an origin phase matched on the gate: prefix", () => {
    expect(content).toContain("**dispatch gate**");
    expect(content).toContain("gate: ${phase} missing ${types}");
  });

  it("shows the gate phase and missing types as evidence", () => {
    expect(content).toContain("Dispatch-gate blocks");
    expect(content).toContain("phase and the missing dispatch types");
  });

  it("includes dispatch gate in the origin phase list", () => {
    expect(content).toContain("merge | dispatch gate | spin-detection");
  });
});

describe("unblock.md — single blocking mechanism", () => {
  it("does not mention a gate hold", () => {
    expect(content).not.toContain("gateHold");
  });
});

describe("unblock.md — argument forms (task id, org/repo#N, org/repo filters)", () => {
  const step1 = () =>
    content.slice(
      content.indexOf("## Step 1: Parse Arguments"),
      content.indexOf("## Step 2: Discover Blocked Tasks"),
    );
  const step6 = () =>
    content.slice(
      content.indexOf("## Step 6: Act on the Human's Choice"),
      content.indexOf("### 6a. Retry"),
    );

  it("advertises all three argument forms in argument-hint", () => {
    const frontmatter = content.slice(0, content.indexOf("---", 3));
    expect(frontmatter).toContain("[task-id | org/repo#N | repo ...]");
  });

  it("Step 1 distinguishes a task id, an org/repo#N PR target, and org/repo filters", () => {
    const s = step1();
    expect(s).toContain("task id");
    expect(s).toContain("org/repo#N");
    expect(s).toMatch(/org\/repo\w* filter/);
  });

  it("Step 1 classifies a token containing # as a PR target and one containing / as a repo filter", () => {
    const s = step1();
    expect(s).toContain("contains `#`");
    expect(s).toContain("contains `/`");
  });

  it("Step 1 case block checks *#* (TARGETS) before */* (REPO_ARGS), so org/repo#N is a PR target", () => {
    // Must fail if the arms are swapped: org/repo#N would then match */* and
    // land in REPO_ARGS (the original bug).
    expect(step1()).toMatch(
      /\*#\*\)\s*TARGETS\+=[\s\S]*\*\/\*\)\s*REPO_ARGS\+=/,
    );
  });

  it("Step 1 catch-all *) arm sends a bare task id to TARGETS, not REPO_ARGS", () => {
    expect(step1()).toMatch(
      /\*\/\*\)\s*REPO_ARGS\+=[^\n]*\n\s*\*\)\s*TARGETS\+=/,
    );
  });

  it("a target skips discovery (Steps 2-3) and goes straight to Step 5", () => {
    const s = step1();
    expect(s).toContain("Steps 2-3");
    expect(s).toContain("straight to Step 5");
  });

  it("fetches a task-id target via GET /tasks/{id}", () => {
    expect(step1()).toMatch(/\/tasks\/\$TARGET_ID/);
    expect(step1()).toContain("GET /tasks/{id}");
  });

  it("looks up an org/repo#N target via GET /prs?repo=&prNumber= (same /prs pattern as Step 3)", () => {
    expect(step1()).toMatch(
      /\/prs\?repo=\$\{?PR_REPO\}?&prNumber=\$\{?PR_NUMBER\}?/,
    );
  });

  it("pins the org/repo#N decision tree: linked-task lookup, no-record stop, PR-only fallback, not-blocked stop", () => {
    const start = content.indexOf("/tasks?repo=${PR_REPO}&pr=${PR_NUMBER}");
    expect(start).toBeGreaterThan(-1);
    const para = content.slice(
      start,
      content.indexOf("## Step 2: Discover Blocked Tasks"),
    );
    expect(para).toContain("/tasks?repo=${PR_REPO}&pr=${PR_NUMBER}");
    expect(para).toContain("no PR record found");
    expect(para).toContain("`status === 'blocked'`");
    expect(para).toContain("`PR.blocked`");
    expect(para).toContain("PR-only record");
    expect(para).toContain("is not blocked");
  });

  it("a target that is not blocked prints so and stops", () => {
    const s = step1();
    expect(s).toContain("is not blocked");
    expect(s).toContain("stop");
  });

  it("no argument or only org/repo filters keeps the discovery behaviour", () => {
    const s = step1();
    expect(s).toContain("If `REPO_ARGS` is empty");
    expect(s).toMatch(/only `org\/repo` filters|only org\/repo filters/);
  });

  it("Step 6 notes unblocking clears both the PR and its linked tasks", () => {
    const s = step6();
    expect(s).toContain("clears both the PR and its linked tasks");
    expect(s).toContain("POST /tasks/:id/unblock");
    expect(s).toContain("POST /prs/:id/unblock");
  });
});

describe("unblock.md — withheld-finding blocks", () => {
  it("maps the withheld-for-privacy reason to the patch phase", () => {
    expect(content).toMatch(/\| \*\*patch\*\* \| `withheld for privacy`/);
  });

  it("looks up the original from review-passes with file and line, or says none is stored", () => {
    const start = content.indexOf("**Withheld-finding blocks (patch).**");
    const block = content.slice(start, content.indexOf("**`main_red:`", start));
    expect(block).toContain("/review-passes?commitSha=");
    expect(block).toContain("originalText");
    expect(block).toContain("{file}:{line}");
    expect(block).toContain("no original text is stored");
  });

  it("tells the human to resolve the withheld threads before retrying", () => {
    const start = content.indexOf("**Withheld-finding blocks (patch).**");
    const block = content
      .slice(start, content.indexOf("**`main_red:`", start))
      .replace(/\s+/g, " ");
    expect(block).toContain("resolve each withheld thread before retrying");
  });

  it("reads the original only in a person's session, never in an agent run", () => {
    const start = content.indexOf("**Withheld-finding blocks (patch).**");
    const block = content
      .slice(start, content.indexOf("**`main_red:`", start))
      .replace(/\s+/g, " ");
    expect(block).toContain("their own interactive terminal session");
    expect(block).toContain("`SLACK_CHANNEL_ID` is set) do not read it");
    expect(block).not.toContain("403");
    expect(block).toContain("does not refuse this read for agent tokens");
  });

  it("records a resolved ledger entry for matched review bodies so a retry clears", () => {
    const start = content.indexOf("**Withheld-finding blocks (patch).**");
    const block = content
      .slice(start, content.indexOf("**`main_red:`", start))
      .replace(/\s+/g, " ");
    expect(block).toContain("/prs/{PR_RECORD_ID}/findings");
    expect(block).toContain(
      '"ref": "{review.commit.oid}@{review.submittedAt}", "disposition": "resolved", "source": "review"',
    );
    expect(block).toContain("Tell the human it was recorded");
  });

  it("says the ledger entry closes the whole review body and confirms other findings first", () => {
    const start = content.indexOf("**Withheld-finding blocks (patch).**");
    const block = content
      .slice(start, content.indexOf("**`main_red:`", start))
      .replace(/\s+/g, " ");
    expect(block).toContain("The entry closes the whole review body");
    expect(block).toContain(
      "confirm the other findings in that body are handled first; record the entry only after they confirm",
    );
  });

  it("never posts the original text", () => {
    expect(content).toContain("Never post the\noriginal text");
  });
});

describe("unblock.md — system cron items pointer", () => {
  it("sends system cron items to /shipwright:system-cron-triage and names what counts as one", () => {
    const para = content
      .split("\n\n")
      .find((p) => p.startsWith("For system cron items"));
    expect(para).toBeDefined();
    expect(para).toContain("/shipwright:system-cron-triage");
    expect(para).toContain("`needs-review:`");
    expect(para).toContain("`needs-plan:`");
    expect(para).toContain("`hitl`");
  });
});
