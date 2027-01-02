# patch: CI-lane guards (CFE-1.1, PH-1.1, PCC-1.1, SLS-2.2)

Mechanics for `skills/patch/SKILL.md` Steps 6b.6 → 6b.7 → 6b.8 → 6b.9. They run in that order after
the 6b.5 claim and before the 6c dispatch. Each one that stops the lane releases the claim with
[lane-shared.md](lane-shared.md)'s release snippet first.

## Step 6b.6: existing-escalation check (CFE-1.1)

Step 5a.7 escalates in List A only. Once its comment exists, CPF-2.3's reply-after-review exclusion
drops the PR from List A; if CI is still red, Step 3c puts it in List D, and without this check a CI-fix
subagent would contradict the recorded HITL decision every cycle.

1. Fetch the PR record fresh (do not trust a possibly-stale claim response):
   ```bash
   PR_RECORD_ID="{PR_RECORD_ID}"  # literal record id from the claim output
   [[ $PR_RECORD_ID == [!{]* ]] || { echo "PR_RECORD_ID is empty - not sending request" >&2; exit 1; }
   PR_RECORD=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID")
   PR_BLOCKED=$(echo "$PR_RECORD" | jq -r '.blocked // false')
   ```
2. Query every task linked to this PR (`PR_RECORD.taskId` no longer exists, PTL-3.1):
   ```bash
   MATCHED_TASKS=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     "$SHIPWRIGHT_TASK_STORE_URL/tasks?repo={org}/{repo}&pr={pr}")
   TASK_BLOCKED=$(echo "$MATCHED_TASKS" | jq -r \
     '[.tasks[]? | select(.status == "blocked")] | length > 0')
   PR_TASK_ID=$(echo "$MATCHED_TASKS" | jq -r '.tasks[0].id // empty')
   ```
   `TASK_BLOCKED` is an **OR across every matched task** of `status == "blocked"` — `hitl` is not a PR gate
   (mirrors `isTaskBlockedForDispatch` in `agent/src/coding/check-helpers.ts`, PTL-1.1). `PR_TASK_ID` is the first match (or empty) and is
   the value Step 6d's model resolution reuses. Existing task blocks still stop dispatch here; new escalations block the PR record only.

**`PR_BLOCKED` is `true` OR `TASK_BLOCKED` is `true`** → do not dispatch. Release the claim, print
`⏸ PR #{pr} already has an unresolved HITL escalation — skipping CI-fix dispatch.`, and end the CI
lane (continue to Step 7).

**Otherwise** → print `6b.6 escalation check: none` and continue to 6b.7. With zero matched tasks, only
`PR_BLOCKED` can trigger the skip.

## Step 6b.7: bundle completeness gate (PH-1.1)

`check-patch.ts`'s `isBundleComplete` (CPB-1.1) only guards the loop-driven path; a human invoking
the command directly bypasses it, and a bundle-mate can start or block between selection and dispatch.
Re-query right before the CI-fix dispatch (mirrors merge.md's live-state re-check):

```bash
# Unbundled branch (listed in the repo's .shipwright/branches.json): only the task that owns this PR gates it.
UNBUNDLED=$(jq -r --arg b "{branch}" '(.unbundled // []) | index($b) != null' "repos/{repo}/.shipwright/branches.json" 2>/dev/null || echo false)
PR_FILTER=""; [ "$UNBUNDLED" = "true" ] && PR_FILTER="&pr={pr}"
# The server filters by in-flight status (and by pr when unbundled); no client-side selection.
BRANCH_TASKS=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_TASK_STORE_URL/tasks?branch={branch}&repo={org}/{repo}&status=pending,in_progress,blocked$PR_FILTER" 2>/dev/null || echo '{"tasks":[],"nextCursor":null}')
INCOMPLETE_TASKS=$(echo "$BRANCH_TASKS" | jq '[.tasks[]? | {id, status}]')
INCOMPLETE=$(echo "$INCOMPLETE_TASKS" | jq 'length')
```

For an `unbundled` branch only the task that owns this PR is checked, so a pending or blocked sibling does not
defer the fix; other branches keep the gate. The command names no branch, it only reads the config.

**`INCOMPLETE > 0`** → do NOT dispatch (a CI fix would land on a branch other tasks are still
building):

1. Release the claim.
2. Print:
   ```
   ⏸ Bundle gate: {INCOMPLETE} task(s) on branch {branch} are still in flight:
     {for each item in INCOMPLETE_TASKS: "  - {id} ({status})"}
     Deferring CI-fix dispatch until bundle-mates reach pr_open.
   ```
3. Stop the whole command — patch is explicit-single-PR-target-only (WLS-3.3), so there is no other
   candidate. Emit `[skip-reason:patch:deferred:bundle-incomplete:{branch}]` alongside `[silent]` (order
   does not matter). The marker lands in `AgentCronRun.skipReason` (admin cron-logs UI) instead of the
   generic `command:no-work`. A bundle-held PR being silently skipped is the intended behavior.

**`INCOMPLETE == 0`** (no tasks on the branch, or all past `pending`/`in_progress`/`blocked`) → continue
to 6b.8.

## Step 6b.8: rerun-first for cancelled-only CI (PCC-1.1)

Re-validates current state; it does not requalify (the candidate provider already saw `hasCancelled`).

**Gate:** `CI_HAS_CANCELLED=true` AND `CI_HAS_FAILING` is not true. A cancelled run is most often a job
that hit `timeout-minutes` (reported as `cancelled`, not `timed_out`) or an external cancellation. A
rerun is a safe, essentially no-op action even for workflows using `concurrency`/`cancel-in-progress`,
because the gate is scoped to the PR's latest-run state, not workflow identity.

**Gate does not hold** (`CI_HAS_FAILING=true`, with or without a cancelled run elsewhere) → skip this
step; continue to 6b.9.

**Cancelled-only** → rerun first; no commit, no dispatch in this branch:

```bash
CANCELLED_RUN_ID="{CANCELLED_RUN_ID}"  # literal run id
gh run rerun "$CANCELLED_RUN_ID" --repo {org}/{repo}
```

Bounded poll (not the full CI gate; 6b.9's single rerun reuses this loop): every 15 seconds, up to 8 times (~2 minutes). Renew the heartbeat
on each iteration:

```bash
PR_RECORD_ID="{PR_RECORD_ID}"  # literal record id from the claim output
if [[ $PR_RECORD_ID == [!{]* ]]; then
  curl -s -o /dev/null -X POST \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/heartbeat"
else echo "PR_RECORD_ID is empty - not sending request" >&2; fi

CANCELLED_RUN_ID="{CANCELLED_RUN_ID}"  # literal run id
gh run view "$CANCELLED_RUN_ID" --repo {org}/{repo} --json status,conclusion
```

Keep polling while `status` is `queued`, `in_progress`, or `waiting`; stop at `status == "completed"`.

- **Terminal `success`, or any non-cancelled, non-failure terminal state** (`neutral`, `skipped`):
  release the claim, print
  `✓ PR #{pr} — cancelled run {CANCELLED_RUN_ID} rerun succeeded, no fix needed — skipping CI-fix dispatch.`,
  skip 6c, and end the CI lane.
- **Rerun ends `cancelled` or `failure`, or the poll window is exhausted** (inconclusive — the rerun
  must not leave the PR in limbo): a repeated-timeout/hang signal. Collect `{repeated-timeout-context}`
  per [lane-ci.md](lane-ci.md), then continue to 6b.9 and on to 6c with the REPEATED TIMEOUT/HANG note.

## Step 6b.9: out-of-scope CI judgment (SLS-2.2, ACM-11.2)

Having read the 6b logs, decide whether the failing check is caused by this PR.

**Main-red path (MRB-1.1) — check first.** Before judging out of scope, check that the same failing
jobs (`CI_FAILURE_SIGNATURE`) are failing on the latest completed CI run of the base branch
(`gh run list --repo {org}/{repo} --branch {base} --status completed --limit 1`). If so, escalate via
`references/escalation-pattern.md` (PR record `blocked: true`) with a `blockedReason` starting `main_red:` naming main's sha and the signature (`reasonCode` `main_red`); post one PR
comment saying the PR is waiting on main and how to resume (re-run CI or update the branch once main is
green, then `{% cmd shipwright:unblock %}`); release the claim and skip 6c–6d.5. **Do NOT write the `ci:` ledger
entry on this path** (an unblock at the same SHA would stay settled). This path ends blocked, so it never
ends `[silent]`. If main is green or its failures differ, continue below.

**Repo-declared escalation (`ci_needs_human:`) — check second.** After the main-red path and before
classification, rerun, and 6c, check whether the repo declared this failure as human-only. Fetch the
list from the **base** branch (never the PR head, so a PR cannot exempt itself):

```bash
gh api "repos/{org}/{repo}/contents/.shipwright/ci-escalations.json?ref={base}" --jq .content | base64 -d
```

The file is a JSON list of `{check, logPattern, reason}` (schema:
[ci-escalations-schema.md](../ci-escalations-schema.md)). An entry matches when a failing job named
`check` has a 6b log matching `logPattern` (a regex). On the first match, escalate via
`references/escalation-pattern.md` (PR record `blocked: true`) with `blockedReason` `ci_needs_human: {reason}`, `reasonCode` `ci_needs_human` and temp-file slug `ci-needs-human`. Post ONE PR
comment naming the failing check and the reason, and saying how to resume: a human or planning pass
resolves it, then `{% cmd shipwright:unblock %}`. Release the claim and skip 6c–6d.5. **Do NOT write the `ci:` ledger
entry on this path.** It runs before the external-CI and rerun judgments because a declared match is
deterministic and those are model judgment. **Fail open:** no file (404), an unreadable or non-JSON file,
a non-list document, an entry missing a string `check`, `logPattern` or `reason`, or a `logPattern` that
is not a valid regex is ignored (skip that entry, or the whole file when unparseable) and normal
classification continues. No match keeps current behavior. This path ends blocked, so it never ends
`[silent]`.

**Classify the failure** (read the 6b logs; same signature, same head). Exactly one of three outcomes (a failure patch cannot fix on this PR is always the second or third):

1. **Caused by this PR, or you cannot tell** → write nothing and continue to 6c.
2. **Cause outside the PR's repo** (an expired or missing credential or secret, an unavailable
   third-party service or registry, a runner or infra outage, a required check owned by another repo)
   → **external-CI block**, below.
3. **Possibly intermittent** (a network timeout, a runner crash or lost connection, a test that
   passes on retry, no link to the PR's diff) → **one rerun**, below.
None of these paths writes the `ci:` rejected finding. Merge needs every run green and `check-patch.ts`
skips a settled failure, so a `ci:` entry would leave the PR stuck with nothing marked blocked. Without
it, an unblock while the check still fails makes patch judge the failure again. (Existing saved `ci:`
findings still settle their exact head and signature; readers are unchanged.) A path that ends here
blocks, so it never ends `[silent]`.

### External-CI block

Escalate via `references/escalation-pattern.md` (PR record `blocked: true`) with `blockedReason`
`external_ci: {failing check} — {cause outside this repo}`, `reasonCode` `external_ci` and temp-file slug `external-ci`. Post one PR
comment naming the failing check, the cause, and how to resume: fix the cause, rerun the failed check,
then `{% cmd shipwright:unblock %}`. Release the claim and skip 6c–6d.5.

### One rerun for a possibly intermittent failure

At most one rerun per head commit. The attempt is recorded durably before rerunning, under a ref that
does not start with `ci:` so no reader treats it as a settled failure:

```bash
HEAD_SHA=$(gh pr view {pr} --repo {org}/{repo} --json headRefOid --jq .headRefOid)
CI_FAILURE_SIGNATURE='{CI_FAILURE_SIGNATURE}'  # literal value printed in Step 6b
RUN_ID="{RUN_ID}"  # literal run id printed in Step 6b
RETRY_REF="ci-retry:$HEAD_SHA:$CI_FAILURE_SIGNATURE"
FAILED_RUN_ID="$RUN_ID"  # the latest failed run lane-ci.md 6b resolved and read logs from
# Fail closed: a failed curl, a jq error, or any output other than "false" counts as retried.
PR_RECORD_ID="{PR_RECORD_ID}"  # literal record id from the claim output
PR_RECORD_JSON=""  # an empty id or signature leaves this empty, which counts as retried
if [[ $PR_RECORD_ID == [!{]* ]] && [[ $CI_FAILURE_SIGNATURE == [!{]* ]]; then
  PR_RECORD_JSON=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID") || PR_RECORD_JSON=""
else echo "PR_RECORD_ID or CI_FAILURE_SIGNATURE is empty - not sending request" >&2; fi
ALREADY_RETRIED=$(printf '%s' "$PR_RECORD_JSON" | \
  jq -r --arg r "$RETRY_REF" '[.findings[]? | select(.ref == $r)] | length > 0' 2>/dev/null) \
  || ALREADY_RETRIED=true
[ "$ALREADY_RETRIED" = "false" ] || ALREADY_RETRIED=true
echo "ALREADY_RETRIED=$ALREADY_RETRIED FAILED_RUN_ID=$FAILED_RUN_ID RETRY_REF=$RETRY_REF"
```

- **`ALREADY_RETRIED` is true** (an earlier run retried this exact failure at this head, then an unblock
  brought patch back) → do not rerun. Record why by blocking again: `ci_flaky: {failing check} failed
  again after it was already retried once at {HEAD_SHA}; no new commit since` (`reasonCode` `ci_flaky`) with the comment below.
- **Otherwise** POST the marker (`"ref": "$RETRY_REF"`, `"disposition": "rejected"`, `"source":
  "patch"`, `"evidence": "retrying possibly intermittent failure of {failing check}"`; if the POST fails,
  block instead of rerunning, with `reasonCode` `ci_flaky`):

  ```bash
  PR_RECORD_ID="{PR_RECORD_ID}"  # literal record id from the claim output
  [[ $PR_RECORD_ID == [!{]* ]] || { echo "PR_RECORD_ID is empty - not sending request" >&2; exit 1; }
  curl -sf -X POST -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/findings" \
    -d '{"ref": "{RETRY_REF}", "disposition": "rejected", "source": "patch", "evidence": "retrying possibly intermittent failure of {failing check}"}' \
    > /dev/null || echo "⚠ retry marker POST failed — block instead of rerunning (reasonCode 'ci_flaky')"
  ```

  Record the run's current attempt, then rerun:

  ```bash
  FAILED_RUN_ID="{FAILED_RUN_ID}"  # literal run id printed above
  PRE_RERUN_ATTEMPT=$(gh run view "$FAILED_RUN_ID" --repo {org}/{repo} --json attempt --jq .attempt)
  echo "PRE_RERUN_ATTEMPT=$PRE_RERUN_ATTEMPT"
  gh run rerun "$FAILED_RUN_ID" --failed --repo {org}/{repo}
  ```

  Then poll exactly like 6b.8 (every 15 seconds up to 8 times, heartbeat each iteration), except the
  poll reads `gh run view "$FAILED_RUN_ID" --repo {org}/{repo} --json status,conclusion,attempt`
  (`CANCELLED_RUN_ID` is empty on this path) and sleeps 15 seconds before every read, including the
  first. Right after the rerun the run can still show the old attempt as completed/failure, so a
  terminal result counts only when `attempt` is higher than `PRE_RERUN_ATTEMPT`, or when a
  non-`completed` status was seen earlier in this poll. A stale read of the old attempt is ignored and
  polling continues.
  - Counted terminal `success`/`neutral`/`skipped` → release, print
    `✓ PR #{pr} — rerun of {failing check} passed (intermittent), no fix needed — skipping CI-fix dispatch.`,
    skip 6c, end the CI lane.
  - Counted terminal failure or `cancelled`, or the poll window runs out (including with only stale
    reads) → block with `blockedReason`
    `ci_flaky: {failing check} failed again after one rerun (retried once at {HEAD_SHA})` and `reasonCode`
    `ci_flaky`.

The `ci_flaky:` block uses the same escalation pattern (slug `ci-flaky`, `reasonCode` `ci_flaky`) and one PR comment naming the
failing check, that it was retried once and failed again, and how to resume: fix it or rerun the check,
then `{% cmd shipwright:unblock %}`. Release the claim and skip 6c–6d.5.

A later push changes `$HEAD_SHA`, so the retry marker stops matching and a new commit gets its own single
rerun.
