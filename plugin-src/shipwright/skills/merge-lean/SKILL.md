---
name: merge-lean
description: Merge an approved, CI-green PR, mark its task-store records merged, and watch post-merge CI — lean spine-plus-references variant of merge
argument-hint: "[org/repo#number | number]"
---

# Merge (lean)

Merge a PR, mark its linked task-store records merged, and watch post-merge CI on the squash commit. The loop's merge phase: it does not run
canary or promote and never marks anything deployed. A post-merge CI failure blocks the affected tasks for a human. Mechanics live in
`plugins/shipwright/references/merge/`; each step ends with a **Proof:** line, the signal that it ran
(`plugins/shipwright/references/required-steps/merge.json`). Guards stay here; when one fires, apply its stop rule and Read the linked reference.

**This command runs autonomously. Do not pause for user input unless pre-flight fails.**

> **Task store setup:** This command updates task status in the Shipwright task store. If `SHIPWRIGHT_TASK_STORE_URL` or `SHIPWRIGHT_TASK_STORE_TOKEN` is missing, invoke `{% cmd shipwright:task-store %}` for setup instructions.

## Arguments

`{% args %}` is **required**: `org/repo#number`, or `number` / `#number` (org/repo from `GET $SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config`
with `Authorization: Bearer $SHIPWRIGHT_AGENT_API_KEY`, `.repos[0]`, default `app-vitals/shipwright`; bare numbers only check the first repo).
No arguments → respond `[silent]` and stop, no GitHub scan. An optional trailing `[preclaim:{recordId}:{commitSha}]` marker
(`formatPreClaimMarker`, loop orchestrator only): strip it before parsing and keep `PRECLAIM_RECORD_ID` and `PRECLAIM_COMMIT_SHA`
(unset when absent). Step 3a validates it against the live head.

## Step 1: Resolve Target PR

Look up the task (`GET /tasks?repo={org}/{repo}&pr={pr}`): `TASK_ID`, `TASK_STATUS`, `TASK_IDS` (every `pr_open` task on the PR, bundle-mates
included). No task or status not `pr_open` → `MERGE_ONLY=true`, no task updates. Every early exit below releases a pre-claim first
(`POST /prs/$PRECLAIM_RECORD_ID/release`). Mechanics: [target-and-bundle-gate.md](../../references/merge/target-and-bundle-gate.md).

### 1a. Own-PRs-Only Check

Compare the canonical PR author (strip `app/` and `[bot]`, lowercase) with `AGENT_LOGIN` from `scripts/login-identity.ts`. Not equal → release any
pre-claim, skip silently and stop; only own PRs are merged here. Print the `MERGE: PR #{pr}` banner otherwise.
**Proof:** `[step-ran:1a] <result>` in the closing message.

### 1b. Bundle Completeness Gate

No sibling task on the PR's branch may be `pending`, `in_progress` or `blocked` (an `unbundled` branch in `.shipwright/branches.json` checks only
the task owning this PR). A failed or malformed lookup fails closed: release the pre-claim, emit `[skip-reason:merge:bundle-unverified:{HEAD_BRANCH}]`
with `[silent]` and stop. In-flight siblings → release the pre-claim, print the `⏸ Bundle gate` block, emit
`[skip-reason:merge:bundle-incomplete:{HEAD_BRANCH}]` with `[silent]` and stop. An empty valid result proceeds.
**Proof:** `[step-ran:1b] <result>`.

## Step 2: Pre-flight Checks (GitHub API only)

### 2a. Verify PR Approval

`reviewDecision == "APPROVED"` → `approval_source = "github"`. Otherwise read `allowSelfReview` from the agent config with `select(. != null)`
(never `// empty`; default `false`); only when true does a clean APPROVE review body (leading `APPROVE` after stripping `**`, or a
`Verdict: APPROVE` label) count as `approval_source = "self_review"`. No approval → release the pre-claim, print `✗ Pre-flight failed: PR #{pr} is not approved.` and stop.
Exact queries and messages: [approval-and-checks.md](../../references/merge/approval-and-checks.md).
**Proof:** `[step-ran:2a] <result>`.

### 2b. Verify All Checks Are Green

Fetch every Actions run for the head SHA (no workflow-name filter) and pass them to `scripts/is-ci-green.ts` (latest run per `workflow_id`;
`success`/`skipped`/`neutral` are green; an empty list is not green). Not `true` → release the pre-claim, print
`✗ Pre-flight failed: not all checks are green on PR #{pr} head ({HEAD_SHA[0..7]}).` and stop. Then print the 2c pre-flight summary.
**Proof:** `[step-ran:2b] <result>`.

## Step 3: Merge

### 3a. Claim PR Record (pre-merge lock)

Fetch `HEAD_SHA_PRE_MERGE`. Pre-Claim Fast Path: a marker whose `PRECLAIM_COMMIT_SHA` equals it is trusted (`PR_RECORD_ID = PRECLAIM_RECORD_ID`, skip the
claim call); a stale marker is released first, then self-claim. No marker → `POST /prs/claim` with `phase: "merge"`. `409` → print
`⏸ PR #{pr} is already claimed by another merge run — skipping.` and stop without merging.
**Proof:** `[step-ran:3a] <result>`.

### 3b. Squash Merge

`gh pr merge {pr} --repo {org}/{repo} --squash`, capturing output and exit code; never bypass branch protection. Non-zero exit → release the claim, mark the
**PR record** (never the task) `blocked` with a `jq -n --arg` body: branch protection ("base branch policy prohibits the merge") or generic failure; print the
failure and stop. On success poll `state` until `MERGED` (12 × 5s, check first), capture `SQUASH_SHA`; not merged in 60s → release the claim and stop.
**Never PATCH the task to `blocked` for a merge failure or conflict** (patch handles DIRTY PRs). Then PATCH every `TASK_IDS` task to `merged` with `mergedAt`
(skip in merge-only mode). Mechanics: [claim-and-merge.md](../../references/merge/claim-and-merge.md).
**Proof:** `[step-ran:3b] <result>`.

### 3c. Update PullRequest Record (post-merge)

`PATCH /prs/$PR_RECORD_ID` with `state: merged`, `mergedAt`, `reviewState: approved`, `commitSha: $SQUASH_SHA`; a failure warns and continues. Then release the claim.
**Proof:** `[step-ran:3c] <result>`.

## Step 4: Post-Merge CI Watch

Poll CI on `SQUASH_SHA` every 30s for up to 10 minutes as one foreground Bash call (`timeout: 600000`, sleep inside the loop body, never a leading `sleep N`),
using `scripts/is-ci-green.ts`. Green → tasks stay `merged`. A failed run is classified by `scripts/classify-ci-failure.ts` (fail closed to `real-failure`);
an `infra-flake` is rerun once per run id; `real-failure` or an exhausted rerun blocks every `TASK_IDS` task with `Post-merge CI failed` (or the PR record in
merge-only mode). Still pending at timeout → tasks stay `merged`. Classification send, rerun and block details:
[post-merge-ci.md](../../references/merge/post-merge-ci.md).
**Proof:** `[step-ran:4] <result>`.

## Step 5: Print Handoff

Cap the final response at 3-5 lines (cron posts nobody can reply to): `MERGED: {task_id}`, `PR:   #{pr} — {pr_title}`, `SHA:  {SQUASH_SHA[0..7]}`, the PR URL.
Format: [handoff.md](../../references/merge/handoff.md).
**Proof:** the handoff block and `[step-ran:5] <result>`. End the run with one `[step-ran:<step-id>] <result>` line per step you ran (1a, 1b, 2a, 2b, 3a, 3b, 3c, 4, 5) and one
`[missed-step:<step-id>] <reason>` line per required step not done; a missing reason never blocks the run ([stated-reasons.md](../../references/stated-reasons.md)).
