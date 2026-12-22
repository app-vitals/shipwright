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

