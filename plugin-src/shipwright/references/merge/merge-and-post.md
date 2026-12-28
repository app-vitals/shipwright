# Steps 3a, 3b, 3c: claim, squash merge, record update

Mechanics for `skills/merge-lean/SKILL.md`; copied unchanged from the default `merge` skill. Paths resolve from `plugins/shipwright/references/merge/`.

### 3a. Claim PR Record (pre-merge lock)

Before merging, claim the PR record with `phase: "merge"`. GitHub itself prevents a PR from
being double-merged, but without this claim, two overlapping merge runs can both pass Step 2's
approval/CI checks and both proceed to merge and watch post-merge CI, risking duplicate work.

```bash
HEAD_SHA_PRE_MERGE=$(gh pr view {pr} --repo {org}/{repo} --json headRefOid -q '.headRefOid')
```

**Pre-Claim Fast Path.** If a pre-claim marker was captured in Step 1, validate it against
`HEAD_SHA_PRE_MERGE` — the live head just fetched above — before trusting it; the head can
have moved since the orchestrator claimed (Step 2's pre-flight checks take time):

- **`HEAD_SHA_PRE_MERGE == PRECLAIM_COMMIT_SHA`** (marker is current): trust it. Set
  `PR_RECORD_ID = PRECLAIM_RECORD_ID` and **skip the claim call below** — the orchestrator's
  pre-claim already holds this PR under `phase: "merge"`. Proceed directly to Step 3b
  (`PR_RECORD_ID` is reused by the post-merge update in Step 3c).
- **`HEAD_SHA_PRE_MERGE != PRECLAIM_COMMIT_SHA`** (stale marker — new commits landed between
  the orchestrator's claim and now) **or no marker present**: self-claim with the call below.
  If the marker was stale, release the stale pre-claim (`/prs/$PRECLAIM_RECORD_ID/release`)
  first.

```bash
PR_CLAIM=$(curl -s -o /tmp/pr_claim_merge.json -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/claim" \
  -d "$(jq -n --arg repo "{org}/{repo}" --argjson prNumber {pr} --arg commitSha "$HEAD_SHA_PRE_MERGE" \
        --arg authorLogin "$PR_AUTHOR" --arg headRef "$HEAD_BRANCH" \
        --arg claimedBy "${SHIPWRIGHT_AGENT_ID:-local}" \
        '{claimedBy: $claimedBy, repo: $repo, prNumber: $prNumber, commitSha: $commitSha, phase: "merge", authorLogin: $authorLogin, headRef: $headRef}')")
PR_RECORD_ID=$(jq -r '.id // empty' /tmp/pr_claim_merge.json)
```

**If `PR_CLAIM` is `409`** (another merge run already claimed this PR at phase `merge`):
do NOT merge. Print:
```
⏸ PR #{pr} is already claimed by another merge run — skipping.
```
There is no other candidate to fall back to. Stop here.

**Otherwise** (`200` or `201`): the claim succeeded. `PR_RECORD_ID` is reused by the
post-merge update in Step 3c — no second claim call is needed. Proceed to Step 3b.

### 3b. Squash Merge

Squash merge the PR — regardless of `approval_source` from Step 2a — capturing combined
output and exit code explicitly rather than trusting an unchecked exit:

```bash
MERGE_OUTPUT=$(gh pr merge {pr} --repo {org}/{repo} --squash 2>&1)
MERGE_EXIT=$?
```

This no longer forces the merge through unconditionally: the command now defers to GitHub's
branch protection natively rather than bypassing it. In practice this rarely blocks — both
maintainer accounts are configured as `bypass_actors` on the active CODEOWNERS ruleset
(`require_code_owner_review: true`, ruleset id `18495740`) enforced on `main`, and other
repos this agent merges into may have no review requirement configured at all — so the
branch-protection-block detection below is a defensive backstop for the rare case (a PR
opened under a different identity, or ruleset config drift), not the common path.

**If `MERGE_EXIT != 0`** (the merge command itself failed — nothing to poll for), check
whether the failure is a branch-protection block:

```bash
if echo "$MERGE_OUTPUT" | grep -qi "base branch policy prohibits the merge"; then
  IS_BRANCH_PROTECTION_BLOCK=true
else
  IS_BRANCH_PROTECTION_BLOCK=false
fi
```

**Branch-protection-block case** (`IS_BRANCH_PROTECTION_BLOCK=true`, per the
`auto-bump-chart.yml` PR #1084 precedent — GitHub's GraphQL error text when a required
review is missing and no bypass applies): release the pre-merge claim from Step 3a first,
then mark the PR record `blocked` (never the linked task — blocked goes on the work item this command operates on). The `blockedReason` must name the underlying gap
explicitly — a self-review APPROVE body does not satisfy GitHub's native required-review
rule, which nothing here forces past anymore:

```bash
[ -n "$PR_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/release"

if [ -n "$PR_RECORD_ID" ]; then
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID" \
    -d '{"blocked": true, "blockedReason": "Merge blocked by branch protection — a self-review APPROVE does not satisfy the native GitHub required-review rule; a human must add a real approval or configure this identity as a ruleset bypass actor."}' | jq .
fi
```

Print and stop:
```
✗ Merge blocked by branch protection — PR #{pr} requires a real GitHub approval.
  A self-review APPROVE does not satisfy GitHub's native required-review rule.
  A human must add a real approval, or configure this identity as a ruleset bypass actor.
```

**Generic merge-failure case** (`MERGE_EXIT != 0` but `IS_BRANCH_PROTECTION_BLOCK=false`):
release the pre-merge claim first, then mark the PR record `blocked` (never the linked task) with a reason
referencing the captured output for diagnosis. Build the JSON body with `jq -n --arg` rather
than interpolating `$MERGE_OUTPUT` directly into a quoted string — `gh`'s error output can
contain quotes or newlines that would otherwise produce invalid JSON:

```bash
[ -n "$PR_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/release"

if [ -n "$PR_RECORD_ID" ]; then
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID" \
    -d "$(jq -n --arg reason "Squash merge failed — $MERGE_OUTPUT" '{"blocked": true, "blockedReason": $reason}')" | jq .
fi
```

Print and stop:
```
✗ Squash merge failed on PR #{pr}.
  {MERGE_OUTPUT}
  Check the PR on GitHub — a human may need to resolve this manually.
```

**Success case** (`MERGE_EXIT == 0`): fall through to the existing poll-for-completion step
below — the merge command succeeded, but GitHub may still take a moment to reflect the
`"MERGED"` state.

Poll for the merge to complete — check `gh pr view {pr} --json state --jq '.state'` every
5 seconds, up to 60 seconds, as `for i in $(seq 1 12); do <check> && break; sleep 5; done`
(check first, sleep inside the loop body; never start a Bash command with a standalone
`sleep N` — the harness blocks it). When the state becomes `"MERGED"`, capture the squash SHA:

```bash
SQUASH_SHA=$(gh api "repos/{org}/{repo}/git/refs/heads/main" --jq '.object.sha')
```

If the state has not become `"MERGED"` after 60 seconds, release the pre-merge claim from
Step 3a so a subsequent retry is not blocked by a stale `phase: "merge"` lock — the merge
never completed, so nothing is actually in flight:

```bash
[ -n "$PR_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/release"
```

Then print and stop:
```
✗ Merge did not complete within 60 seconds (last state: {state}).
  Check the PR on GitHub — it may require a human to resolve a merge conflict or branch protection issue.
```

**Do not PATCH the task to `status: "blocked"` here.** A merge conflict is routine and
self-recoverable — `check-patch.ts`'s candidate logic already detects any `DIRTY` PR
independent of task status and fixes it automatically, no human required. Marking the task
`blocked` would hide it from candidate lists that explicitly skip PRs whose linked task is
`blocked`, even after patch resolves the conflict, stranding it until a human notices and
corrects the record by hand. Leave the task's status exactly as it was.

Print:
```
✓ Merged PR #{pr} → main
  Squash SHA: {SQUASH_SHA[0..7]}
```

Mark the task (and every bundle-mate task on `TASK_IDS`) merged via the task store — skip if
in merge-only mode:

```bash
for tid in $TASK_IDS; do
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks/$tid" \
    -d "$(jq -n --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{"status": "merged", "mergedAt": $at}')" | jq .
done
```

### 3c. Update PullRequest Record (post-merge)

The record was already claimed pre-merge in Step 3a — `PR_RECORD_ID` is already set, so
this is a plain update against the existing claim, not a redundant claim call:

```bash
if [ -n "$PR_RECORD_ID" ]; then
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID" \
    -d "{\"state\": \"merged\", \"mergedAt\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\", \"reviewState\": \"approved\", \"commitSha\": \"$SQUASH_SHA\"}" \
    > /dev/null 2>&1 || echo "⚠ PATCH /prs/$PR_RECORD_ID failed — continuing"
else
  echo "⚠ Failed to upsert PullRequest record — continuing"
fi
```

Release the claim now that the merge and record update are done, so the PR is not held
until the claim TTL (the post-merge CI watch below does not need it):

```bash
[ -n "$PR_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/release"
```

# Step 4: post-merge CI watch

Mechanics for `skills/merge-lean/SKILL.md`; copied unchanged from the default `merge` skill. Paths resolve from `plugins/shipwright/references/merge/`.

## Step 4: Post-Merge CI Watch

Poll CI on `SQUASH_SHA` every 30 seconds for up to 10 minutes (20 polls), shaped as
`for i in $(seq 1 20); do <check> && break; sleep 30; done` (check first, sleep inside the loop
body; never start a Bash command with a standalone `sleep N` — the harness blocks it). Run the whole
watch as ONE foreground Bash call (`timeout: 600000`) with the sleep inside the loop; do not
background it and then `sleep N; tail` its output, and do not start a command with `sleep N; ...`
— the harness blocks both. Do not report MERGED while any run is still `in_progress`. This watch never
runs canary or promote and never marks anything deployed — it only decides whether the merged
tasks stay `merged` or get `blocked` for a human.

```bash
REPO="{org}/{repo}"
ALL_GREEN=false
for i in $(seq 1 20); do
  RUNS_JSON=$(gh api "repos/$REPO/actions/runs?per_page=50" \
    --jq "[.workflow_runs[] | select(.head_sha == \"$SQUASH_SHA\") | {id, name, workflow_id, run_number, run_attempt, status, conclusion}]")
  ALL_GREEN=$(bun run "{% plugin_root %}/scripts/is-ci-green.ts" "$RUNS_JSON")
  [ "$ALL_GREEN" = "true" ] && break
  sleep 30
done
```

Never start a Bash command with `sleep N;` (or `sleep N && ...`) — the harness blocks
leading sleeps. Keep the `sleep 30` inside the loop body, after the check, as above.

Print progress on each poll: `[{elapsed}m] {name}: {status}/{conclusion} | ...` (use `-` for
runs not yet seen). `is-ci-green.ts` dedups by `workflow_id` (latest `run_number`), treats
`success`, `skipped` and `neutral` as green, and fails closed on an empty run list.

**Green** (`ALL_GREEN == "true"`):
```
✓ Post-merge CI passed ({elapsed}m)
```
Tasks stay `merged`. If `RERUN_IDS` is non-empty, first re-send each rerun run's row with the
**Send the classification** block in 4a below (`{conclusion}` = the rerun's green conclusion, same `CLASS`), so a
passing flake is stored with its outcome. No other task-store writes. Proceed to Step 5.

**Failed run** (`ALL_GREEN` is not `"true"` and a latest-per-workflow run has a terminal
non-green `conclusion` — `failure`, `cancelled`, `timed_out`, `action_required`, `stale`, or
`startup_failure`):
```
✗ Post-merge CI failed — {name}
  Logs: gh run view {id} --log --failed
```

**4a. Classify the failed run.** Before blocking anything, build the BKH-1.1 classifier input
(`conclusion`, `jobs` with their `steps`, and the tail of the failed log) and run it:
```bash
RUN_JSON=$(gh run view {id} --json conclusion,jobs --repo "$REPO")
FAILED_LOG=$(gh run view {id} --log-failed --repo "$REPO" 2>/dev/null | tail -n 200)
CLASS_INPUT=$(jq -nc --argjson run "$RUN_JSON" --arg log "$FAILED_LOG" \
  '{conclusion: $run.conclusion, jobs: [$run.jobs[] | {name, conclusion, steps: [.steps[] | {name, conclusion}]}], failedStepLog: $log}')
CLASS=$(bun run "{% plugin_root %}/scripts/classify-ci-failure.ts" "$CLASS_INPUT")
# CLASS = {"classification":"infra-flake"|"real-failure","reason":"...","scanNeverRan":true|false}
```
If any of these commands fails, treat the run as a real failure (fail closed).

**Send the classification.** Right after the classifier returns, send its result as the optional
`classification` on this workflow's CI result with `PATCH /prs/$PR_RECORD_ID` `ciResults` (see
[task-store-pr-tracking.md](../../../../docs/task-store-pr-tracking.md#ci-workflow-results)). This
writes only the failed workflow's result (`phase: post_merge`); no other result is written, and the
watch, block and single rerun below are unchanged. Skip the send when the classifier failed closed
(empty or `null` `classification`). The send upserts the whole row, so it carries the failed job
names from `RUN_JSON` (`null` when it was not read) and the failed run's `run_attempt` from
`RUNS_JSON` as `{run_attempt}` (the same entry that gave `{name}`, `{conclusion}` and `{id}`; a blank
or non-numeric value is sent as `1`, so it never empties the body). `finalConclusion` depends on
what happens next:
- **`infra-flake` that 4b will rerun** (`{id}` not in `RERUN_IDS`): omit `finalConclusion`, so the
  row stays pending (`ciBaseRed` provisional) until the rerun resolves.
- **`real-failure`**: send the failed `{conclusion}` as `finalConclusion`.
- **Rerun resolved** (`{id}` already in `RERUN_IDS`: an exhausted rerun here, or a passing rerun on
  Green below): send the rerun's `{conclusion}` as `finalConclusion`, `attemptCount` 2 and
  `attemptConclusions` `[attempt 1, rerun]`.
```bash
CLS=$(echo "$CLASS" | jq -r '.classification // empty' 2>/dev/null)
FIRST="{conclusion}"; FC="{conclusion}"; ATTEMPT="{run_attempt}"; ATTEMPTS=null
if [[ " $RERUN_IDS " == *" {id} "* ]]; then
  FIRST=$(gh api "repos/$REPO/actions/runs/{id}/attempts/1" --jq .conclusion 2>/dev/null) || FIRST="{conclusion}"
  ATTEMPT=2
  ATTEMPTS=$(jq -nc --arg a "$FIRST" --arg b "{conclusion}" '[$a, $b]')
elif [ "$CLS" = "infra-flake" ]; then
  FC=""   # 4b reruns it: leave finalConclusion pending
fi
if [ -n "$PR_RECORD_ID" ] && [ -n "$CLS" ]; then
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID" \
    -d "$(jq -nc --arg sha "$SQUASH_SHA" --arg wf "{name}" --arg c "$FIRST" --arg fc "$FC" \
      --arg attempt "$ATTEMPT" --arg cls "$CLS" --argjson attempts "$ATTEMPTS" \
      --argjson run "${RUN_JSON:-null}" \
      '{ciResults: [({commitSha: $sha, workflowName: $wf, phase: "post_merge", firstConclusion: $c, attemptCount: (($attempt | tonumber?) // 1), classification: $cls, failedJobNames: (if $run then [$run.jobs[]? | select(.conclusion == "failure") | .name] else null end)} + (if $fc == "" then {} else {finalConclusion: $fc} end) + (if $attempts then {attemptConclusions: $attempts} else {} end))]}')" >/dev/null \
    || echo "⚠ Could not send the CI classification — continuing"
fi
```
A failed send (or no `PR_RECORD_ID`) prints a warning and never blocks the merge step: continue to
4b either way.

**4b. Rerun an infra flake once.** Keep a `RERUN_IDS` list (empty at the start of the watch).
There is at most one rerun per run ID. If `classification` is `infra-flake` and `{id}` is not
in `RERUN_IDS`:
```bash
gh run rerun {id} --failed --repo "$REPO"
RERUN_IDS="$RERUN_IDS {id}"
echo "↻ Post-merge CI infra flake ({reason}) — rerunning failed jobs of run {id} once"
```
Then resume the poll loop (re-poll every 30 seconds). The 10-minute cap from the start of
the watch still applies: if it is exhausted while the rerun is pending, fall through to the
**Pending at timeout** branch below (tasks stay `merged`). A rerun keeps the same run ID with
a higher `run_attempt`, so seeing `{id}` in a terminal non-green state again means the rerun
also failed.

**4c. Block.** Block when the classification is `real-failure`, or when it is `infra-flake`
and `{id}` is already in `RERUN_IDS` (rerun exhausted). Pick the reason once, then use it in
both the task branch and the PR-record branch below, so the two never diverge:
```bash
BLOCK_REASON="Post-merge CI failed — run ID: {id}"   # real failure: exact, unchanged text
# infra flake, rerun exhausted — scanNeverRan true:  scan never ran
BLOCK_REASON="Post-merge CI failed (infra, rerun exhausted) — run ID: {id} — scan never ran (checkout/runner/startup failure before the scan executed)"
# infra flake, rerun exhausted — scanNeverRan false: scan ran and failed
BLOCK_REASON="Post-merge CI failed (infra, rerun exhausted) — run ID: {id} — scan ran and failed (infra signature, not a clean scan result)"
```
(Assign only the one that applies; the first line is the default for real failures.) Every
variant keeps the `Post-merge CI failed` substring that `{% cmd shipwright:unblock %}` matches on.

Block every task on `TASK_IDS` (not just the primary — bundle-mates were merged together and
fail together). Only do so when Step 3b actually marked them merged: in merge-only mode
(`MERGE_ONLY=true`) the tasks were never moved to `merged`, so PATCHing `blocked` onto them
would regress their status (e.g. an already `deployed`/`done` task). In merge-only mode, or when
no task is linked, flag the PR record instead (both the task branch and the PR-record branch use
the same `BLOCK_REASON` and the same rerun-once behavior above):
```bash
if [ "$MERGE_ONLY" != "true" ] && [ -n "$TASK_IDS" ]; then
  for tid in $TASK_IDS; do
    curl -sf -X PATCH \
      -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
      -H "Content-Type: application/json" \
      "$SHIPWRIGHT_TASK_STORE_URL/tasks/$tid" \
      -d "{\"status\": \"blocked\", \"blockedReason\": \"$BLOCK_REASON\"}" | jq .
  done
elif [ -n "$PR_RECORD_ID" ]; then
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID" \
    -d "{\"blocked\": true, \"blockedReason\": \"$BLOCK_REASON\"}" | jq .
fi
```
Proceed to Step 5.

**Pending at timeout** (10 minutes elapsed, `ALL_GREEN` still not `"true"`, every run still
`queued`/`in_progress`): leave the tasks `merged` — do not block them and do not change their
status. Print:
```
⚠ Post-merge CI still pending after 10 minutes.
  Check manually: gh api repos/{org}/{repo}/actions/runs?head_sha={SQUASH_SHA}
```
Proceed to Step 5.

# Step 5: handoff

Mechanics for `skills/merge-lean/SKILL.md`, copied unchanged from the default `merge` skill.

## Step 5: Print Handoff

Cron runs post the final response to a channel where nobody can reply in the moment, so **cap
the final response at 3-5 lines**: a status line, counts and a link. Detail (CI watch logs,
check tables, bundle-mate lists) stays out of the response. `[silent]` behavior is unchanged.

```
MERGED: {task_id}
PR:   #{pr} — {pr_title}
SHA:  {SQUASH_SHA[0..7]}
{pr_url}
```

