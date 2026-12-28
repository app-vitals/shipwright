# Steps 1, 1a, 1b: target PR, own-PR check, bundle gate

Mechanics for `skills/merge-lean/SKILL.md`, copied unchanged from the default `merge` skill.

## Step 1: Resolve Target PR

Parse `{% args %}` using the rules in the Arguments section above to extract `org`, `repo`,
and `pr`.

Look up the task via the task store:

```bash
TASK_JSON=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_TASK_STORE_URL/tasks?repo={org}/{repo}&pr={pr}" | jq .)
TASK_ID=$(echo "$TASK_JSON" | jq -r '.tasks[0].id // empty')
TASK_TITLE=$(echo "$TASK_JSON" | jq -r '.tasks[0].title // empty')
TASK_STATUS=$(echo "$TASK_JSON" | jq -r '.tasks[0].status // empty')
# Same response as TASK_ID/TASK_STATUS: a second request could fail on its own and leave TASK_IDS empty.
TASK_IDS=$(echo "$TASK_JSON" | jq -r '[.tasks[] | select(.status == "pr_open") | .id] | join(" ")')
```

**Bundled PRs (`TASK_IDS`).** A single PR can carry several tasks. `TASK_IDS` is the
space-separated list of every `pr_open` task on this PR, including the primary — bundle-mates
already past `pr_open` (e.g. `deployed`/`done`) are excluded so they are never regressed to
`merged`. Marking merged (Step 3b)
and the post-merge CI watch (Step 4) loop over `TASK_IDS`, so bundle-mates are merged and
watched or blocked together.

**Releasing a pre-claim.** If a pre-claim marker was supplied, the orchestrator already holds
a `phase: "merge"` claim on this PR. Every early exit below (not authored by us, bundle gate,
pre-flight failure) must release it first so the PR is not stuck until the claim TTL:

```bash
[ -n "$PRECLAIM_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PRECLAIM_RECORD_ID/release"
```

If `TASK_ID` is empty or `TASK_STATUS` is not `"pr_open"`, proceed in **merge-only mode** — no
todos update will be performed. Set `MERGE_ONLY=true` for this case (else `MERGE_ONLY=false`);
Step 4's failure path reads it.

### 1a. Own-PRs-Only Check

Get the current agent's own canonical GH login (via the login-identity helper — the REST `/user` endpoint 403s under installation tokens) and verify the PR was authored by the agent:

```bash
AGENT_LOGIN=$(bun run "{% plugin_root %}/scripts/login-identity.ts" {org}/{repo})
PR_AUTHOR=$(gh pr view {pr} --repo {org}/{repo} --json author --jq '.author.login')
```

Compare canonical forms on both sides — `gh pr view` reports a bot as `app/<slug>`, which `AGENT_LOGIN` never carries:

```bash
PR_AUTHOR_CANON=$(printf '%s' "$PR_AUTHOR" | sed -E 's#^app/##; s#\[bot\]$##' | tr '[:upper:]' '[:lower:]')
```

If `PR_AUTHOR_CANON != AGENT_LOGIN`, this PR was not authored by the current agent — release any pre-claim (see above), skip it silently and stop. Only PRs we authored go through this merge command.

Print:
```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MERGE: PR #{pr}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Repo:   {org}/{repo}
Task:   {task_id} — {task_title}  (or "standalone merge" if no task found)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

### 1b. Bundle Completeness Gate

Before running pre-flight checks, verify that all tasks on this branch are `pr_open` or
beyond (i.e., no bundle-mates are still in flight). This prevents merging a PR while
sibling tasks on the same branch are still being developed or are blocked.

```bash
HEAD_BRANCH=$(gh pr view {pr} --repo {org}/{repo} --json headRefName --jq '.headRefName')
# Unbundled branch (listed in the repo's .shipwright/branches.json): only the task that owns this PR gates it.
UNBUNDLED=$(jq -r --arg b "$HEAD_BRANCH" '(.unbundled // []) | index($b) != null' "repos/{repo}/.shipwright/branches.json" 2>/dev/null || echo false)
PR_FILTER=""; [ "$UNBUNDLED" = "true" ] && PR_FILTER="&pr={pr}"
# The server filters by in-flight status (and by pr when unbundled); no client-side selection.
BRANCH_TASKS=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_TASK_STORE_URL/tasks?branch=$HEAD_BRANCH&repo={org}/{repo}&status=pending,in_progress,blocked$PR_FILTER" 2>/dev/null)
# A failed or malformed response (no .tasks array) is NOT an empty bundle.
if ! echo "$BRANCH_TASKS" | jq -e '.tasks | type == "array"' >/dev/null 2>&1; then
  BUNDLE_LOOKUP_FAILED=1
fi
INCOMPLETE_TASKS=$(echo "$BRANCH_TASKS" | jq '[.tasks[]? | {id, status}]')
INCOMPLETE=$(echo "$INCOMPLETE_TASKS" | jq 'length')
```

**Unbundled branches.** A branch listed under `unbundled` in `.shipwright/branches.json` does not bundle: its
tasks serialize with one PR each, so only the task whose `pr` is this PR is checked — a `pending`, `in_progress`
or `blocked` sibling does not hold the merge. Every other branch keeps the gate above. The command names no
branch; it only reads the config (missing or malformed file → every branch is gated as before).

**If `BUNDLE_LOOKUP_FAILED=1`** (curl failed or the response has no `tasks` array): fail closed. Release any
pre-claim, print `⏸ Bundle gate: cannot verify bundle completeness for branch {HEAD_BRANCH} (task-store lookup failed); will retry next tick.`,
emit `[skip-reason:merge:bundle-unverified:{HEAD_BRANCH}]` alongside `[silent]`, and stop, exactly like the
bundle-incomplete branch below. A valid response with an empty `tasks` array is a valid empty result and proceeds.

**If `INCOMPLETE > 0`**: do NOT proceed to pre-flight. Release any pre-claim first, then print:
```
⏸ Bundle gate: {INCOMPLETE} task(s) on branch {HEAD_BRANCH} are still in flight:
  {for each item in INCOMPLETE_TASKS: "  - {id} ({status})"}
  Waiting for bundle-mates to reach pr_open before merging.
```
Stop here. There is no other candidate to fall back to. Emit `[skip-reason:merge:bundle-incomplete:{HEAD_BRANCH}]`
alongside `[silent]` (interpolating `{HEAD_BRANCH}` from the value fetched above) — order
relative to `[silent]` does not matter, both are recognized regardless of position. The
skip-reason marker records exactly which branch's bundle gate blocked this dispatch in the
`AgentCronRun.skipReason` field, visible in the admin cron-logs UI, instead of the generic
`command:no-work` reason the loop orchestrator falls back to for silent dispatches that
don't tag a specific reason (see `agent/src/loop-orchestrator.ts` and `agent/src/markers.ts`).

**Otherwise** (`INCOMPLETE == 0` — no tasks tracked, or all tasks are `pr_open` or beyond):
proceed to Step 2.

# Steps 2a, 2b, 2c: approval and green checks

Mechanics for `skills/merge-lean/SKILL.md`; copied unchanged from the default `merge` skill. Paths resolve from `plugins/shipwright/references/merge/`.

### 2a. Verify PR Approval

Check the PR's review status from GitHub:

```bash
gh pr view {pr} --repo {org}/{repo} --json reviewDecision,reviews \
  --jq '{decision: .reviewDecision, approvals: [.reviews[] | select(.state == "APPROVED") | .author.login]}'
```

**If `reviewDecision` is `"APPROVED"`**: Record `approval_source = "github"` and `approvers = [list]`. Proceed to Step 2b.

**If `reviewDecision` is not `"APPROVED"`**: Read `allow_self_review` DB-first,
then hardcoded default — the same order as review.md's Step 1:
```bash
ALLOW_SELF_REVIEW=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config" | jq -r '.allowSelfReview | select(. != null)')
```
Use `select(. != null)`, **not** `// empty` — jq's `//` treats `false` as absent, so
`// empty` would silently discard a deliberately-set `allowSelfReview: false` from the DB
and fall through to the hardcoded default. Same idiom as review.md's Step 1.

If `ALLOW_SELF_REVIEW` is empty (the DB has no record yet, or the config fetch failed), use the hardcoded
`allow_self_review` default: false. If
`allow_self_review` is true, fetch the PR's
reviews from GitHub and check if any review has a clean APPROVE body — either a leading
`APPROVE` (strip any leading markdown bold markers (`**`) first, since the review skill
posts `"**APPROVE**"`) or a `Verdict: APPROVE` label anywhere in the body (the narrative
self-review convention, case-insensitive, optional `**` around either word — mirrors
`agent/src/check-helpers.ts`'s `isCleanApproveBody`, shared by `agent/src/check-merge.ts`'s
`hasSelfApproveReview` and `agent/src/check-patch.ts`'s `isSelfCleanApprove`):

```bash
gh pr view {pr} --repo {org}/{repo} --json reviews \
  --jq '[.reviews[] | .body] | any(
    (sub("^\\s*";"") | sub("^\\*+";"") | startswith("APPROVE"))
    or test("verdict\\**\\s*:\\s*\\**approve\\b"; "i")
  )'
```

A matching review is one whose stripped body `startsWith("APPROVE")` or that contains a
`Verdict: APPROVE` label. If a matching review is found: Record `approval_source =
"self_review"` and proceed to Step 2b.
Print:
```
ℹ No GitHub approval. Proceeding on clean APPROVE review.
```

If no matching review is found (or `allow_self_review` is false), release any pre-claim
(`/prs/$PRECLAIM_RECORD_ID/release`, see Step 1), then print and stop:
```
✗ Pre-flight failed: PR #{pr} is not approved.
  GitHub reviewDecision: {decision}
  No APPROVE review found on GitHub for this PR.
  Options:
    1. Have a human approve the PR on GitHub, or
    2. Run {% cmd shipwright:review %} on the PR — once an APPROVE review is posted, re-run {% cmd shipwright:merge %}.
```

### 2b. Verify All Checks Are Green

Fetch the PR's head commit, then query the Actions API directly for every workflow run at
that SHA (Actions:Read scope — works on public and private repos with a fine-grained PAT,
unlike `statusCheckRollup`, which requires the GitHub Checks permission that fine-grained
PATs cannot be granted on private repos):

```bash
HEAD_SHA=$(gh pr view {pr} --repo {org}/{repo} --json headRefOid -q '.headRefOid')
RUNS_JSON=$(gh api "repos/{org}/{repo}/actions/runs?head_sha=$HEAD_SHA" --jq '.workflow_runs')
ALL_GREEN=$(bun run "{% plugin_root %}/scripts/is-ci-green.ts" "$RUNS_JSON")
```

No workflow-name filter is applied — every run for the head SHA is fetched and handed to the
shared `is-ci-green.ts` classifier (CIG-1.1), which dedups the runs by `workflow_id` (keeping
only the highest `run_number` per workflow) so a fixed-and-rerun workflow isn't permanently
blocked by its own stale failure. This catches every required check (e.g. `pr-title-lint`, or
any other repo-specific required workflow), not just a single named CI workflow.

A run is green when its latest-per-`workflow_id` entry has `conclusion` of `success`,
`skipped`, or `neutral`. All latest-per-workflow runs must be green, and there must be at
least one run — an empty run list is not green (fail-closed).

If `ALL_GREEN` is not `"true"` (or the run list is empty), release any pre-claim
(`/prs/$PRECLAIM_RECORD_ID/release`, see Step 1), then print and stop:
```
✗ Pre-flight failed: not all checks are green on PR #{pr} head ({HEAD_SHA[0..7]}).
  Resolve check failures before merging.
```

### 2c. Pre-flight Summary

If both checks pass:
```
✓ Pre-flight passed
  Approval:    {if approval_source == "github": "GitHub — approved by: {approvers}" | if approval_source == "self_review": "Self-review — APPROVE found in GitHub review body"}
  Checks:      all green ({HEAD_SHA[0..7]})
```

