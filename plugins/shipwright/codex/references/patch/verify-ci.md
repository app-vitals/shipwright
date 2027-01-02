# patch: verify CI after patch (Step 6.5) and report (Step 7)

Lanes 4, 5 and 6 each push independently, and a conflict resolution or review-finding fix can leave
CI red in a way no lane re-checks (lane 6 only fires when List D flagged the PR *before* this cycle's
pushes). Before reporting success, verify the PR's current head SHA is green.

## Gate: only if something was pushed

If no lane reached its upsert with a changed head SHA this run, the CI state is what Step 3c already
evaluated. Print and go to Step 7:

```
⏭ No commit pushed this cycle — skipping CI verification.
```

## Step 6.5a: poll for the final CI result

Same "poll the Actions API, dedupe by latest run per workflow, skip cleanly when nothing is
configured" pattern as `references/dev-task/push-and-ci.md`'s CI gate, with a tighter cap: every 30
seconds, up to 10 times (~5 minutes). Re-fetch live:

```bash
REPO="{org}/{repo}"
HEAD_SHA=$(gh pr view {pr} --repo {org}/{repo} --json headRefOid -q '.headRefOid')
echo "HEAD_SHA=$HEAD_SHA"
```

Run the wait as one in-Bash loop, `for i in $(seq 1 10); do <check> && break; sleep 30; done`, and never begin a Bash call with a standalone `sleep N` followed by other commands. On **each** iteration renew the heartbeat, then fetch runs:

```bash
REPO="{org}/{repo}"
HEAD_SHA="{HEAD_SHA}"  # literal sha printed above
[[ $HEAD_SHA == [!{]* ]] || { echo "HEAD_SHA is empty - not sending request" >&2; exit 1; }
PR_RECORD_ID="{PR_RECORD_ID}"  # literal record id from the claim output
if [[ $PR_RECORD_ID == [!{]* ]]; then
  curl -s -o /dev/null -X POST \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/heartbeat"
else echo "PR_RECORD_ID is empty - not sending request" >&2; fi

RUNS_JSON=$(gh api "repos/$REPO/actions/runs?head_sha=$HEAD_SHA&per_page=20" \
  --jq '[.workflow_runs[] | {id, name, workflow_id, run_number, status, conclusion}]')
```

The agent token cannot use the Checks API, so poll via `gh api repos/$REPO/actions/runs`, not `gh pr checks`.

Filter to `head_sha == HEAD_SHA`; keep polling while any run is `queued`, `in_progress`, or `waiting`.
Deduplication (latest run per `workflow_id`) is handled inside the shared classifier (CIG-1.1).

- **No CI configured** (no matching runs after 60 s / 2 polls): print
  `⏭ No CI checks configured — skipping CI verification gate` and go to Step 7.
- **Classify**:
  ```bash
  ALL_GREEN=$(bun run "../../../scripts/is-ci-green.ts" "$RUNS_JSON")
  ```
  `success`, `skipped` and `neutral` count as green. `"true"` → print `✓ CI checks passed after patch`
  and go to Step 7.
- **Window exhausted with anything still failing or pending** → still-red; Step 6.5b.

## Step 6.5b: one bonus CI-fix subagent on still-red

Collect fresh logs the Step 6b way:

```bash
RUN_ID=$(gh run list --branch {branch} --repo {org}/{repo} \
  --json databaseId,conclusion \
  --jq '[.[] | select(.conclusion == "failure")] | first | .databaseId')

gh run view "$RUN_ID" --log --failed --repo {org}/{repo} 2>&1 | tail -200
```

Re-set up the worktree ([lane-shared.md](lane-shared.md) section 1), then dispatch **exactly one** bonus
CI-fix subagent with the Step 6c template from [lane-ci.md](lane-ci.md), substituting these logs for
`CI FAILURE OUTPUT`; `model: PATCH_MODEL`, `wait_agent` on the spawned agent (for a fan-out, one `wait_agent` on all targets; re-wait on a timeout until every agent is final; the child's final message is its result). Do not re-poll or retry after it
reports back, whatever the outcome — a single bonus attempt, not a new fix loop.

- **DONE / DONE_WITH_CONCERNS with a push**: log the fix, go to Step 7.
- **BLOCKED**: reuse Step 6d's escalation exactly (same `blocked: true` PATCH to the PR record, `reasonCode` `ci_fix_blocked`; same comment convention; same claim release). Log the blocker
  and go to Step 7.

## Step 7: report template

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PATCH COMPLETE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
{for each PR in Lists A, C, D:
  "#{pr} — {title} ({org}/{repo}): {✓ Fixed and pushed | ✗ Blocked: {blocker} | ⚠ Concerns: {concern}} — {lane: review findings | merge conflicts | failing CI}
   - {max 3 bullets: what was fixed/resolved, from FINDINGS_ADDRESSED / CONFLICTS_RESOLVED / FAILURES_FIXED; risk and blockers first}
   {PR link}"}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

No process narrative. Fold settle-with-rejected refs (5c.5) and legacy out-of-scope `ci:` refs into the PR's bullets; they are never dropped to fit the 3-bullet cap (merge them or lead with them).
