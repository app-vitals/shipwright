import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MERGE_MD_PATH = join(import.meta.dir, "SKILL.md");

let content: string;

beforeAll(() => {
  content = readFileSync(MERGE_MD_PATH, "utf-8");
});

describe("merge.md — frontmatter", () => {
  it("has a description and argument-hint in frontmatter", () => {
    const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/);
    expect(frontmatterMatch).not.toBeNull();
    const frontmatter = frontmatterMatch?.[1] ?? "";
    expect(frontmatter).toContain("description:");
    expect(frontmatter).toContain("argument-hint:");
    expect(frontmatter).toContain("[org/repo#number | number]");
  });

  it("title is '# Merge'", () => {
    expect(content).toContain("# Merge");
  });

  it("scopes the command to merge-only — no canary/promote", () => {
    const lower = content.toLowerCase();
    expect(lower).toContain("canary");
    expect(lower).toContain("promote");
    // The intro should explicitly state it does NOT run those stages.
    expect(content).toMatch(/does not run|not run|no canary|does NOT run/i);
  });

  it("runs autonomously without pausing for user input unless pre-flight fails", () => {
    expect(content).toContain(
      "This command runs autonomously. Do not pause for user input unless pre-flight fails.",
    );
  });

  it("documents task store setup blurb", () => {
    expect(content).toContain("SHIPWRIGHT_TASK_STORE_URL");
    expect(content).toContain("SHIPWRIGHT_TASK_STORE_TOKEN");
    expect(content).toContain("/shipwright:task-store");
  });
});

describe("merge.md — Arguments section (AC1)", () => {
  function extractArgsSection(md: string): string {
    const match = md.match(/## Arguments[\s\S]*?(?=\n---)/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("requires $ARGUMENTS and documents org/repo#number and bare number forms", () => {
    const section = extractArgsSection(content);
    expect(section).toContain("$ARGUMENTS");
    expect(section).toContain("org/repo#number");
    expect(section).toContain("number");
    expect(section).toContain("required");
  });

  it("infers org/repo from agent config for bare numbers, defaulting to app-vitals/shipwright", () => {
    const section = extractArgsSection(content);
    expect(section).toContain("SHIPWRIGHT_AGENT_API_KEY");
    expect(section).toContain("SHIPWRIGHT_AGENT_ID");
    expect(section).toContain("app-vitals/shipwright");
  });

  it("responds [silent] and stops with no arguments", () => {
    const section = extractArgsSection(content);
    expect(section).toContain("[silent]");
  });

  it("accepts the [preclaim:{recordId}:{commitSha}] marker exactly as review/patch/merge do", () => {
    const section = extractArgsSection(content);
    expect(section).toContain("[preclaim:{recordId}:{commitSha}]");
    expect(section).toContain("formatPreClaimMarker");
    expect(section).toContain("PRECLAIM_RECORD_ID");
    expect(section).toContain("PRECLAIM_COMMIT_SHA");
    expect(content).toContain("Pre-Claim Fast Path");
  });

  it("describes merge as the loop's merge phase, not 'deploy-disabled setups only'", () => {
    expect(content).toContain("merge phase");
    expect(content.toLowerCase()).not.toContain("deploy-disabled");
  });
});

describe("merge.md — Step 1: Resolve Target PR (own-PRs-only + bundle gate)", () => {
  it("looks up the task via a repo-scoped /tasks?repo=...&pr={pr} query", () => {
    // Unscoped by repo, this cross-matches a same-numbered PR in a different
    // repo sharing the task store (PR numbers are per-repo) — confirmed live
    // on squadron PR #119, which resolved to a marketing-site task instead of
    // the correct squadron one.
    expect(content).toContain(
      "$SHIPWRIGHT_TASK_STORE_URL/tasks?repo={org}/{repo}&pr={pr}",
    );
    expect(content).not.toContain('"$SHIPWRIGHT_TASK_STORE_URL/tasks?pr={pr}"');
  });

  it("falls back to merge-only mode language when no task is found", () => {
    expect(content.toLowerCase()).toContain("merge-only mode");
  });

  it("contains own GH login check (AGENT_LOGIN) and PR_AUTHOR comparison", () => {
    expect(content).toContain("AGENT_LOGIN");
    expect(content).toContain("PR_AUTHOR");
    const hasSkipSilently =
      content.includes("skip it silently") || content.includes("skip silently");
    expect(hasSkipSilently).toBe(true);
  });

  it("prints a MERGE: header, not DEPLOY:", () => {
    expect(content).toContain("MERGE: PR #{pr}");
    expect(content).not.toContain("DEPLOY: PR #{pr}");
  });

  it("has a Bundle Completeness Gate section with merge-scoped skip-reason marker", () => {
    const match = content.match(
      /### 1b\. Bundle Completeness Gate[\s\S]*?(?=\n---|\n## )/,
    );
    expect(match).not.toBeNull();
    const section = match?.[0] ?? "";
    expect(section).toContain("[silent]");
    expect(section).toContain(
      "[skip-reason:merge:bundle-incomplete:{HEAD_BRANCH}]",
    );
    expect(section).toContain("tasks?branch=$HEAD_BRANCH&repo={org}/{repo}");
    expect(section).toContain("status=pending,in_progress,blocked");
    expect(section).toContain("pending");
    expect(section).toContain("in_progress");
    expect(section).toContain("blocked");
  });

  it("honors unbundled branches from .shipwright/branches.json without naming a branch", () => {
    const section =
      content.match(
        /### 1b\. Bundle Completeness Gate[\s\S]*?(?=\n---|\n## )/,
      )?.[0] ?? "";
    expect(section).toContain(".shipwright/branches.json");
    expect(section).toContain("unbundled");
    expect(section).toContain('PR_FILTER="&pr={pr}"');
    expect(section).not.toContain("select(.pr == $pr)");
    expect(section).not.toContain("select(.status ==");
    expect(section).not.toMatch(/feat\/release-flow/);
  });

  it("fails closed when the bundle lookup fails, with the bundle-unverified skip reason", () => {
    const match = content.match(
      /### 1b\. Bundle Completeness Gate[\s\S]*?(?=\n---|\n## )/,
    );
    const section = match?.[0] ?? "";
    expect(section).not.toContain('|| echo \'{"tasks":[]');
    expect(section).toContain("BUNDLE_LOOKUP_FAILED");
    expect(section).toContain(
      "[skip-reason:merge:bundle-unverified:{HEAD_BRANCH}]",
    );
    expect(section).toContain("cannot verify");
  });
});

describe("merge.md — Step 2: Pre-flight Checks", () => {
  function extractStep2Section(md: string): string {
    const match = md.match(
      /## Step 2: Pre-flight Checks[\s\S]*?(?=\n## Step 3)/,
    );
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("verifies PR approval via GitHub reviewDecision or clean self-review APPROVE body", () => {
    const section = extractStep2Section(content);
    expect(section).toContain("reviewDecision");
    expect(section).toContain("APPROVED");
    expect(section).toContain("allow_self_review");
    expect(section).not.toContain("agent-policy.md");
    expect(section).toContain('startsWith("APPROVE")');
    expect(section).toContain(
      "Verdict: APPROVE".toLowerCase() === "verdict: approve"
        ? "verdict"
        : "verdict",
    );
  });

  it("strips leading bold markdown markers before comparing the self-review body", () => {
    const section = extractStep2Section(content);
    expect(section).toContain('sub("^\\\\*+";"")');
  });

  it("verifies all checks are green on the PR head commit via the actions/runs API", () => {
    const section = extractStep2Section(content);
    expect(section).toContain("headRefOid");
    expect(section).toContain("actions/runs");
    expect(section).toContain("head_sha");
  });

  it("does not query gh pr view for statusCheckRollup / CheckRun / StatusContext fields", () => {
    const section = extractStep2Section(content);
    expect(section).not.toContain("json headRefOid,statusCheckRollup");
    expect(section).not.toContain("CheckRun");
    expect(section).not.toContain("StatusContext");
  });

  it("delegates green-classification to the shared is-ci-green.ts CLI instead of freehand jq", () => {
    const section = extractStep2Section(content);
    expect(section).toContain("is-ci-green.ts");
    expect(section).not.toContain("group_by(.name)");
    expect(section).not.toContain("max_by(.created_at)");
  });

  it("has a pre-flight summary subsection", () => {
    const section = extractStep2Section(content);
    expect(section).toContain("Pre-flight");
    expect(section).toContain("Pre-flight passed");
  });

  it("fails with a clear message when the PR is not approved", () => {
    const section = extractStep2Section(content);
    expect(section).toContain("not approved");
  });

  it("fails with a clear message when not all checks are green", () => {
    const section = extractStep2Section(content);
    expect(section).toContain("not all checks are green");
  });

  describe("Step 2a policy read-path is DB-first with hardcoded fallback (APM-1.2, ARD-1.1)", () => {
    it("fetches GET /agents/:id/config using the established config-fetch curl+jq pattern before reading the file", () => {
      const section = extractStep2Section(content);
      expect(section).toContain("$SHIPWRIGHT_AGENT_API_KEY");
      expect(section).toContain("$SHIPWRIGHT_API_URL");
      expect(section).toContain("/agents/$SHIPWRIGHT_AGENT_ID/config");
      expect(section).toContain("allowSelfReview");
    });

    it("extracts allowSelfReview with a null-only guard so a legitimate false survives tier 1", () => {
      const section = extractStep2Section(content);
      expect(section).toContain("jq -r '.allowSelfReview | select(. != null)'");
      // jq's `//` treats false as absent, which would silently drop a
      // deliberately-set `allowSelfReview: false` and fall through to the hardcoded default.
      expect(section).not.toContain(".allowSelfReview // empty");
      expect(section).toContain("`select(. != null)`, **not** `// empty`");
    });

    it("does not read the removed state/agent-policy.md file tier", () => {
      const section = extractStep2Section(content);
      expect(section).not.toContain("agent-policy.md");
    });

    it("still documents the hardcoded false default and its rationale", () => {
      const section = extractStep2Section(content);
      expect(section).toContain("`allow_self_review` default: false");
    });

    it("does not add auto_post_reviews/min_confidence/max_findings reads -- merge.md only needs allow_self_review", () => {
      const section = extractStep2Section(content);
      expect(section).not.toContain("autoPostReviews");
      expect(section).not.toContain("minConfidence");
      expect(section).not.toContain("maxFindings");
    });
  });
});

describe("merge.md — Step 3: Merge (claim, squash-merge, task-store update)", () => {
  function extractStep3Section(md: string): string {
    const match = md.match(/## Step 3: Merge[\s\S]*?(?=\n## Step 4)/);
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("claims the PR record under phase: merge", () => {
    const section = extractStep3Section(content);
    expect(section).toContain("/prs/claim");
    expect(section).toContain('phase: "merge"');
    expect(section).not.toContain('phase: "deploy"');
    expect(section).not.toContain('\\"phase\\": \\"deploy\\"');
  });

  it("pre-claim fast path skips the claim call when the marker matches the live head", () => {
    const section = extractStep3Section(content);
    expect(section).toContain("HEAD_SHA_PRE_MERGE == PRECLAIM_COMMIT_SHA");
    expect(section).toContain("skip the claim call below");
    expect(section).toContain("HEAD_SHA_PRE_MERGE != PRECLAIM_COMMIT_SHA");
  });

  it("releases a pre-claim on pre-flight failure and early exits (no leaked phase=merge claim)", () => {
    const step1 = content.slice(
      content.indexOf("## Step 1:"),
      content.indexOf("## Step 3:"),
    );
    expect(step1).toContain("PRECLAIM_RECORD_ID");
    expect(step1).toContain("/prs/$PRECLAIM_RECORD_ID/release");
    expect(step1.toLowerCase()).toContain("release");
    expect(step1).toContain("Pre-flight failed");
  });

  it("releases the claim after the post-merge record update", () => {
    const idx = content.indexOf("### 3c.");
    const after = content.slice(idx, content.indexOf("## Step 4"));
    expect(after).toContain("/prs/$PR_RECORD_ID/release");
  });

  it("claim call appears before the gh pr merge call", () => {
    const claimIdx = content.indexOf("/prs/claim");
    const mergeIdx = content.indexOf("gh pr merge {pr}");
    expect(claimIdx).toBeGreaterThan(-1);
    expect(mergeIdx).toBeGreaterThan(-1);
    expect(claimIdx).toBeLessThan(mergeIdx);
  });

  it("skips the merge and does not merge when the claim returns 409", () => {
    const section = extractStep3Section(content);
    expect(section).toContain("409");
    const hasSkipLanguage =
      section.includes("do NOT merge") || section.includes("skipping");
    expect(hasSkipLanguage).toBe(true);
  });

  it("squash-merges without --admin, deferring to native branch protection", () => {
    const section = extractStep3Section(content);
    expect(section).toContain("gh pr merge {pr} --repo {org}/{repo} --squash");
    const mergeIdx = section.indexOf(
      "gh pr merge {pr} --repo {org}/{repo} --squash",
    );
    const mergeLineEnd = section.indexOf("\n", mergeIdx);
    expect(section.slice(mergeIdx, mergeLineEnd)).not.toContain("--admin");
  });

  it("polls for MERGED state for up to 60 seconds", () => {
    const section = extractStep3Section(content);
    expect(section).toContain("60 seconds");
    expect(section).toContain("MERGED");
  });

  it("releases the pre-merge claim if the merge does not complete within 60 seconds", () => {
    // A stuck/timed-out merge must not leave the phase: "deploy" claim dangling —
    // otherwise a retry within the claim TTL hits a spurious 409.
    const timeoutIdx = content.indexOf("did not complete within 60 seconds");
    expect(timeoutIdx).toBeGreaterThan(-1);
    const beforeTimeout = content.slice(0, timeoutIdx);
    const releaseIdx = beforeTimeout.lastIndexOf("/prs/$PR_RECORD_ID/release");
    expect(releaseIdx).toBeGreaterThan(-1);
    // The release call must come after the pre-merge claim and before the timeout message
    const claimIdx = content.indexOf("/prs/claim");
    expect(releaseIdx).toBeGreaterThan(claimIdx);
  });

  it("does not PATCH task status to blocked on a merge-timeout/conflict failure", () => {
    // Scoped to the post-merge-command timeout failure only (a stuck/slow MERGED-state
    // poll) — distinct from the pre-merge MERGE_EXIT != 0 branch-protection-block and
    // generic-failure cases above, which block the PR record instead.
    const timeoutIdx = content.indexOf("did not complete within 60 seconds");
    expect(timeoutIdx).toBeGreaterThan(-1);
    const nextSectionIdx = content.indexOf("### 3c.", timeoutIdx);
    expect(nextSectionIdx).toBeGreaterThan(timeoutIdx);
    const failureSection = content.slice(timeoutIdx, nextSectionIdx);
    expect(failureSection).not.toContain('"status": "blocked"');
    expect(failureSection.toLowerCase()).toContain("do not patch the task");
  });

  it("PATCHes the task to status: merged with mergedAt", () => {
    const section = extractStep3Section(content);
    expect(section).toContain("$SHIPWRIGHT_TASK_STORE_URL/tasks/$tid");
    expect(section).toContain("merged");
    expect(section).toContain("mergedAt");
  });

  it("updates the PullRequest record post-merge with state=merged, mergedAt, reviewState=approved, commitSha", () => {
    const section = extractStep3Section(content);
    const postMergeIdx = section.indexOf(
      "Update PullRequest Record (post-merge)",
    );
    expect(postMergeIdx).toBeGreaterThan(-1);
    const postMergeSection = section.slice(postMergeIdx, postMergeIdx + 1200);
    expect(postMergeSection).toContain("/prs/$PR_RECORD_ID");
    expect(postMergeSection).toContain("merged");
    expect(postMergeSection).toContain("mergedAt");
    expect(postMergeSection).toContain("reviewState");
    expect(postMergeSection).toContain("approved");
    expect(postMergeSection).toContain("SQUASH_SHA");
    // Not a redundant claim call.
    expect(postMergeSection.includes("/prs/claim")).toBe(false);
  });

  it("rationale describes deferring to native branch protection via bypass_actors, not force-bypassing with --admin", () => {
    const section = extractStep3Section(content);
    const lower = section.toLowerCase();
    expect(lower).toContain("bypass_actors");
    expect(lower).toContain("defer");
    expect(section).not.toContain("bypasses branch protection (including");
  });

  it("Step 3b captures MERGE_OUTPUT and MERGE_EXIT explicitly and detects a branch-protection block", () => {
    const section = extractStep3Section(content);
    expect(section).toContain("MERGE_OUTPUT");
    expect(section).toContain("2>&1");
    expect(section).toContain("MERGE_EXIT");
    expect(section).toContain("$?");
    expect(section).toContain("grep -qi");
    expect(section).toContain("base branch policy prohibits the merge");
  });

  it("branch-protection-block and generic merge-failure cases release the claim and PATCH only the PR record with blocked: true", () => {
    const section = extractStep3Section(content);
    const start = section.indexOf("**Branch-protection-block case**");
    const end = section.indexOf("**Success case**");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const failures = section.slice(start, end);
    // Both cases release the claim and PATCH the PR record with blocked: true.
    expect(failures.match(/\/prs\/\$PR_RECORD_ID\/release/g)?.length).toBe(2);
    expect(failures.match(/"blocked": true/g)?.length).toBe(2);
    expect(failures.match(/-X PATCH/g)?.length).toBe(2);
    expect(
      failures.match(/\$SHIPWRIGHT_TASK_STORE_URL\/prs\/\$PR_RECORD_ID"/g)
        ?.length,
    ).toBe(2);
    // Never PATCH the linked task to blocked in these two blocks.
    expect(failures).not.toContain("/tasks/$TASK_ID");
    expect(failures).not.toMatch(/\\?"status\\?"\s*:\s*\\?"blocked\\?"/);
    expect(failures).toContain("blockedReason");
    expect(failures).toContain("Squash merge failed");
  });
});

describe("merge.md — Step 5: Print Handoff", () => {
  it("has a terminal handoff block with MERGED, PR, and SHA lines", () => {
    const match = content.match(/## Step 5: Print Handoff[\s\S]*$/);
    expect(match).not.toBeNull();
    const section = match?.[0] ?? "";
    expect(section).toContain("MERGED:");
    expect(section).toContain("PR:");
    expect(section).toContain("SHA:");
  });
});

describe("merge.md — out of scope: no deploy/canary/promote pipeline logic", () => {
  it("does not contain canary revert-PR logic", () => {
    expect(content).not.toContain("CANARY FAILED");
    expect(content).not.toContain("revert/canary-");
  });

  it("does not contain a health probe step", () => {
    expect(content.toLowerCase()).not.toContain("health check");
    expect(content).not.toContain("/health");
  });

  it("does not poll for Deploy/Canary/Promote workflow runs", () => {
    expect(content).not.toContain("Promote to Prod");
    expect(content).not.toContain("ARC desync");
  });

  it("does not mark the task status as deploying/deployed", () => {
    expect(content).not.toContain('"status": "deploying"');
    expect(content).not.toContain('"status": "deployed"');
  });
});

describe("merge.md — Step 4: post-merge CI watch", () => {
  function extractWatch(md: string): string {
    const match = md.match(
      /## Step 4: Post-Merge CI Watch[\s\S]*?(?=\n## Step 5)/,
    );
    expect(match).not.toBeNull();
    return match?.[0] ?? "";
  }

  it("polls CI on the squash SHA every 30s for up to 10 minutes via is-ci-green.ts", () => {
    const section = extractWatch(content);
    expect(section).toContain("SQUASH_SHA");
    expect(section).toContain("30 seconds");
    expect(section).toContain("10 minutes");
    expect(section).toContain("is-ci-green.ts");
  });

  it("marks every bundle-mate task merged and watches them together", () => {
    expect(content).toContain("TASK_IDS");
    expect(content).toContain('"status": "merged"');
    expect(extractWatch(content)).toContain("every task on `TASK_IDS`");
  });

  it("builds TASK_IDS from pr_open tasks only so later-status bundle-mates are not regressed", () => {
    expect(content).toContain(
      `TASK_IDS=$(echo "$TASK_JSON" | jq -r '[.tasks[] | select(.status == "pr_open") | .id] | join(" ")')`,
    );
  });

  it("derives TASK_IDS from the same TASK_JSON response, not a second unchecked request", () => {
    expect(content).not.toContain("&pr={pr}&status=pr_open");
    expect(content).not.toMatch(/TASK_IDS=\$\(curl/);
  });

  it("blocks every linked task with blockedReason naming the failed run id (no legacy note)", () => {
    const section = extractWatch(content);
    expect(section).toContain("Post-merge CI failed — run ID: {id}");
    expect(section).toContain("blockedReason");
    expect(section).toMatch(/\\"status\\": \\"blocked\\"/);
    expect(section).not.toContain('\\"note\\"');
  });

  it("guards the failure-path task block with the merge-only condition", () => {
    const section = extractWatch(content);
    expect(content).toContain("MERGE_ONLY=true");
    expect(section).toContain(
      '[ "$MERGE_ONLY" != "true" ] && [ -n "$TASK_IDS" ]',
    );
  });

  it("flags the PR record blocked:true with blockedReason when no task is linked", () => {
    const section = extractWatch(content);
    expect(section).toContain("/prs/$PR_RECORD_ID");
    expect(section).toContain('\\"blocked\\": true');
  });

  it("leaves tasks merged on green and on pending-at-timeout, printing a manual-check line", () => {
    const section = extractWatch(content);
    expect(section).toContain("Post-merge CI passed");
    expect(section).toContain("still pending after 10 minutes");
    expect(section).toContain("Check manually");
    expect(section).toContain("leave");
    expect(section).toContain("merged");
  });
});

describe("merge.md — Step 4 infra-flake rerun-once (BKH-1.2)", () => {
  let section = "";
  beforeAll(() => {
    section =
      content.match(
        /## Step 4: Post-Merge CI Watch[\s\S]*?(?=\n## Step 5)/,
      )?.[0] ?? "";
  });

  it("classifies the failed run with classify-ci-failure.ts before blocking", () => {
    expect(section).toContain("classify-ci-failure.ts");
    expect(section).toContain("gh run view");
    expect(section).toContain("--log-failed");
    expect(section).toContain("scanNeverRan");
  });

  it("reruns an infra-flake once per run ID with gh run rerun --failed", () => {
    expect(section).toContain("gh run rerun");
    expect(section).toContain("--failed");
    expect(section).toContain("RERUN_IDS");
    expect(section).toMatch(/one rerun per run ID/i);
  });

  it("uses the exhausted-infra reason and distinguishes scan-never-ran from ran-and-failed", () => {
    expect(section).toContain(
      "Post-merge CI failed (infra, rerun exhausted) — run ID: {id}",
    );
    expect(section).toMatch(/scan never ran/i);
    expect(section).toMatch(/scan ran and failed/i);
  });

  it("keeps the exact real-failure reason and applies the rerun to both branches", () => {
    expect(section).toContain(
      'BLOCK_REASON="Post-merge CI failed — run ID: {id}"',
    );
    expect(section).toContain('\\"blockedReason\\": \\"$BLOCK_REASON\\"');
    expect(section).toContain("/tasks/$tid");
    expect(section).toContain("/prs/$PR_RECORD_ID");
    expect(section).toMatch(/both (the )?(task|branches)/i);
    expect(section).toContain("BLOCK_REASON");
  });

  it("exhausted reason still matches unblock.md's 'Post-merge CI failed' pattern", () => {
    const unblock = readFileSync(
      join(import.meta.dir, "..", "..", "skills", "unblock", "SKILL.md"),
      "utf-8",
    );
    expect(unblock).toContain("Post-merge CI failed");
    expect(
      "Post-merge CI failed (infra, rerun exhausted) — run ID: 1",
    ).toContain("Post-merge CI failed");
    expect(section).toContain("Post-merge CI failed (infra, rerun exhausted)");
  });
});

describe("merge.md — out of scope: no revert PR, no deployed writes", () => {
  it("does not port the canary-failure revert PR or the 'Post-merge CI failed' sweep", () => {
    expect(content).not.toContain("gh pr create");
    expect(content.toLowerCase()).not.toContain("revert pr");
    expect(content).not.toContain("Step 2-pre");
  });

  it("never writes deployed / deployedAt", () => {
    expect(content).not.toContain("deployedAt");
    expect(content).not.toMatch(/\\?"status\\?"\s*:\s*\\?"deployed\\?"/);
  });
});

describe("merge.md — Step 5: capped final summary (CSM-2.7)", () => {
  const section = () =>
    content.match(/## Step 5: Print Handoff[\s\S]*$/)?.[0] ?? "";

  it("caps the final response at 3-5 lines with a link", () => {
    expect(section()).toContain("3-5 lines");
    expect(section()).toContain("{pr_url}");
  });

  it("leaves [silent] behavior unchanged", () => {
    expect(content).toContain("respond `[silent]` and stop");
  });
});

describe("merge.md — Step 4: sends the classifier result", () => {
  const step4 = () =>
    content.match(/## Step 4: Post-Merge CI Watch[\s\S]*?\n## Step 5/)?.[0] ??
    "";

  it("sends the classification after running the classifier, leaving block and rerun wording intact", () => {
    const s = step4();
    const classify = s.indexOf("classify-ci-failure.ts");
    const send = s.indexOf("**Send the classification.**");
    const rerun = s.indexOf("**4b. Rerun an infra flake once.**");
    expect(classify).toBeGreaterThan(-1);
    expect(send).toBeGreaterThan(classify);
    expect(rerun).toBeGreaterThan(send);
    expect(s).toContain("ciResults");
    expect(s).toContain("classification: $cls");
    expect(s).toContain("writes only the failed workflow's result");
    expect(s).toContain("There is at most one rerun per run ID.");
    expect(s).toContain("**4c. Block.**");
    expect(s).toContain("Post-merge CI failed (infra, rerun exhausted)");
  });

  it("sends a final conclusion only for real failures or resolved reruns, and failed job names", () => {
    const s = step4();
    expect(s).toContain('--arg fc "$FC"');
    expect(s).toContain(
      '(if $fc == "" then {} else {finalConclusion: $fc} end)',
    );
    expect(s).toContain('FIRST="{conclusion}"; FC="{conclusion}"');
    expect(s).toContain('--argjson run "$' + '{RUN_JSON:-null}"');
    expect(s).toContain("failedJobNames: (if $run then");
    for (const field of [
      "commitSha: $sha",
      "workflowName: $wf",
      'phase: "post_merge"',
      "firstConclusion: $c",
      "attemptCount: (($attempt | tonumber?) // 1)",
      "classification: $cls",
    ]) {
      expect(s).toContain(field);
    }
  });

  it("leaves a rerunnable infra-flake pending instead of sending its failed conclusion", () => {
    const s = step4();
    expect(s).toMatch(/elif \[ "\$CLS" = "infra-flake" \]; then\n\s+FC=""/);
    expect(s).toContain("omit `finalConclusion`, so the\n  row stays pending");
  });

  it("skips the send when the classifier failed closed with an empty classification", () => {
    const s = step4();
    expect(s).toContain(
      "CLS=$(echo \"$CLASS\" | jq -r '.classification // empty' 2>/dev/null)",
    );
    expect(s).toContain('if [ -n "$PR_RECORD_ID" ] && [ -n "$CLS" ]; then');
    expect(s).toContain("Skip the send when the classifier failed closed");
  });

  it("re-sends a rerun run's row with its outcome, attempt count 2 and attemptConclusions", () => {
    const s = step4();
    expect(s).toContain('if [[ " $RERUN_IDS " == *" {id} "* ]]; then');
    expect(s).toContain("repos/$REPO/actions/runs/{id}/attempts/1");
    expect(s).toContain("ATTEMPT=2");
    expect(s).toContain(
      'ATTEMPTS=$(jq -nc --arg a "$FIRST" --arg b "{conclusion}" \'[$a, $b]\')',
    );
    expect(s).toContain(
      "(if $attempts then {attemptConclusions: $attempts} else {} end)",
    );
    // a rerun that passes ends the watch on Green, which must re-send too
    const green = s.slice(s.indexOf("**Green**"), s.indexOf("**Failed run**"));
    expect(green).toContain("If `RERUN_IDS` is non-empty, first re-send");
    expect(green).toContain("**Send the classification** block");
  });

  it("describes a failed send as a warning that never blocks the merge step", () => {
    const s = step4();
    expect(s).toContain("⚠ Could not send the CI classification — continuing");
    expect(s).toMatch(/failed send[\s\S]*never blocks the merge step/);
  });
});
