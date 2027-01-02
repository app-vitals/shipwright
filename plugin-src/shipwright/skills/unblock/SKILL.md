---
name: unblock
description: Human-facing triage tool for blocked tasks and PRs — discovers escalations, infers which phase raised them, and lets you retry, redirect, or abandon each one
argument-hint: "[task-id | org/repo#N | repo ...]"
---

# Unblock

Discover every `status: 'blocked'` task and `blocked: true` PR in the task store, infer
which pipeline phase escalated each one from its `blockedReason` text, and walk through
them one at a time so a human can decide: **retry**, **redirect**, or **abandon**.

Unlike `dev-task`/`review`/`patch`/`merge`, this command is **not** dispatched by the
`shipwright-loop` cron and is exempt from the Candidate Selection Contract (see
{% include cite-plugin-guide %}) — it self-discovers its own targets because it is a
human-facing triage tool, not an autonomous pipeline phase. It never runs unattended.

For system cron items (patrol findings waiting for a person: `needs-review:`, `needs-plan:` or
`hitl`), use `{% cmd shipwright:system-cron-triage %}`: it checks each item first and says whether the
patrol would file it again.

**This command runs interactively. Present each blocked item and wait for the human's
decision before acting on it — do not batch-act or assume a default choice.**

> **Task store setup:** This command reads and updates tasks/PRs in the Shipwright task
> store. If `SHIPWRIGHT_TASK_STORE_URL` or `SHIPWRIGHT_TASK_STORE_TOKEN` is missing, invoke
> `{% cmd shipwright:task-store %}` for setup instructions.

---

## Step 1: Parse Arguments

`{% args %}` is an optional, space-separated list. Each token is one of three forms,
classified by its shape:

- **Task id** — a task id with no `/` and no `#` (e.g. `task-123`). Targets one task.
- **PR target** — `org/repo#N` (contains `#`). Targets one PR.
- **org/repo filter** — `org/repo` (contains `/` and no `#`). Narrows discovery.

```bash
read -ra ARG_TOKENS <<< "{% args %}"
TARGETS=(); REPO_ARGS=()
for t in "${ARG_TOKENS[@]}"; do
  case "$t" in
    *#*) TARGETS+=("$t") ;;
    */*) REPO_ARGS+=("$t") ;;
    *)   TARGETS+=("$t") ;;
  esac
done
```

If `TARGETS` is non-empty, run in **target mode**: handle each target in order and skip
discovery (Steps 2-3) entirely. Repo filters are ignored in target mode. Target fetch is
described below.

If `TARGETS` is empty (no argument, or only `org/repo` filters are given), run discovery as
before, narrowed by any `org/repo` filters. If `REPO_ARGS` is empty, **do not filter by repo** — discover across every repo the
token's scope allows (an admin token sees all repos; an agent token is limited to its own
repo scope server-side, same as every other list endpoint in this plugin). If one or more
repos are given, pass each as a repeated `?repo=` query param (both `GET /tasks` and
`GET /prs` accept `?repo=` repeatably per `TaskListQuerySchema`/`PrListQuerySchema` — a
single repo behaves as an exact match, multiple repos match any of the list).

Build a reusable query-string suffix:

```bash
REPO_QS=""
for r in "${REPO_ARGS[@]}"; do
  REPO_QS="$REPO_QS&repo=$r"
done
```

---

### Target mode (task id or org/repo#N)

**Task id** — fetch the task directly with `GET /tasks/{id}`:

```bash
TASK_JSON=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TARGET_ID")
```

If its `status` is `blocked`, go straight to Step 5 for that task. Otherwise, if the task has
a `pr`, look up its PR record (`GET /prs?repo=&prNumber=`, as for a PR target below): a patch
or merge escalation blocks only the PR record and leaves the task unblocked, so when that PR
record is `blocked: true`, present it as a blocked-PR item (Step 5, retried via Step 6b). If
neither is blocked, print `✓ {task-id} is not blocked — nothing to triage.` and stop.

**PR target `org/repo#N`** — split into `PR_REPO` and `PR_NUMBER`, then look the PR up with
the same `/prs` pattern as Step 3:

```bash
PR_JSON=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs?repo=${PR_REPO}&prNumber=${PR_NUMBER}")
PR=$(echo "$PR_JSON" | jq -c '.prs[0] // empty')
LINKED_TASKS=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks?repo=${PR_REPO}&pr=${PR_NUMBER}" | jq -c '.tasks[]')
```

If no PR is returned, print `✓ {org/repo#N} — no PR record found.` and stop. Otherwise
collect the blocked linked tasks (`status === 'blocked'`) and present each one in Step 5
(task.pr path). If there are none and `PR.blocked` is true, present the PR record as its own
item, the same as a PR-only record (retried via Step 6b). If
the PR is not blocked and no linked task is blocked, print `✓ {org/repo#N} is not blocked —
nothing to triage.` and stop.

---

## Step 2: Discover Blocked Tasks

```bash
BLOCKED_TASKS_JSON=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks?state=blocked${REPO_QS}")
BLOCKED_TASKS=$(echo "$BLOCKED_TASKS_JSON" | jq -c '.tasks[]')
```

`GET /tasks?state=blocked` delegates to `listBlocked()`, which returns tasks where
`status === 'blocked'` **OR** the task is open with a non-empty `blockedBy` dependency
array. **`blockedBy` is dependency-blocking context (which sibling tasks this one depends
on that aren't done yet) — it is unrelated to escalation blocking and must not be
confused with `blockedReason`.** Only surface an item in this command's triage list when
its `status === 'blocked'` (i.e. it actually carries a `blockedReason` from an escalation);
skip tasks that are merely dependency-blocked (`status` still open, `blockedBy.length > 0`,
no `blockedReason`) — those aren't triage-able here, they resolve themselves once their
dependency completes.

---

## Step 3: Discover Blocked PRs

```bash
BLOCKED_PRS_JSON=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs?blocked=true${REPO_QS}")
BLOCKED_PRS=$(echo "$BLOCKED_PRS_JSON" | jq -c '.prs[]')
```

`GET /prs?blocked=true` returns PRs where `pr.blocked === true` **OR** the PR has a linked
task whose `task.status === 'blocked'`. That means a PR with a linked blocked task can
appear in **both** this list and the blocked-tasks list from Step 2 — dedupe on the
task/PR pairing.

**Do not dedupe on `PullRequest.taskId`.** The column no longer exists (PTL-3.1 removed
it): it was populated only ~10% of the time — most task↔PR links exist solely in the
`Task.pr` direction — so a taskId-based dedup treated most blocked PRs with a real linked
task as PR-only records, and a bundle PR (multiple tasks on one branch) only ever deduped
against whichever single task happened to be stamped into it. Instead, for every blocked
PR, query the task store live for its linked task(s):

```bash
while IFS= read -r pr; do
  PR_REPO=$(echo "$pr" | jq -r '.repo')
  PR_NUMBER=$(echo "$pr" | jq -r '.prNumber')
  LINKED_TASKS_JSON=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks?repo=${PR_REPO}&pr=${PR_NUMBER}")
  LINKED_TASKS=$(echo "$LINKED_TASKS_JSON" | jq -c '.tasks[]')
  # ... match each task in $LINKED_TASKS against $BLOCKED_TASKS by id, below
done <<< "$BLOCKED_PRS"
```

`GET /tasks?repo=&pr=` can return **more than one** task for a single PR — a bundle branch
carries several tasks against the same `pr` number. Dedupe against **every** matched task,
not just one: for each task returned by the lookup, if that task's `id` also appears in the
Step 2 `BLOCKED_TASKS` list, triage it once as a task-with-PR item (Step 5's task.pr-having
path) per match — a two-task bundle where both tasks are blocked produces two triage items,
not one collapsed item. Only when the `/tasks?repo=&pr=` lookup returns **zero** tasks is
the PR a genuinely PR-only record with no linked task to dedupe against.

When the lookup returns linked tasks but **none** of them is in `BLOCKED_TASKS`, the PR is
blocked on its own record. This is the normal result of a patch or merge escalation, which
blocks only the PR record and leaves its tasks at `pr_open`. Triage that PR as its own
blocked-PR item, exactly like a PR-only record: parse the PR's `blockedReason` and retry it via
`POST /prs/:id/unblock` (Step 6b). `POST /tasks/:id/unblock` would return `409` for its
tasks, since they are not blocked.

**Note on automatically-cleared blocks:** Patch-phase blocks are automatically cleared when a PR is merged (see the "Automatic block clearing on terminal PR states" section in `docs/task-store-dispatch-guards.md`). Merge-phase blocks (Post-merge CI failed, Deploy stage failed, etc.) persist. So a merged PR with only a patch-phase block (merge-conflict, CI-fix blocked, etc.) will not appear in the blocked list — it was already unblocked automatically. If you expect to see a block but do not, check whether the PR was already merged and had a patch-phase reason.

If both `BLOCKED_TASKS` and `BLOCKED_PRS` are empty after dedup, print and stop:

```
✓ Nothing to triage — no blocked tasks or PRs found.
```

---

## Step 4: Infer Origin Phase

For each item, parse the reason text against the known patterns below. Match on substring
containment, not exact equality — several patterns include a dynamic suffix (a run ID, a
subagent's own detail) after a fixed prefix.

- **PR-only records and blocked-PR items:** parse `.blockedReason` on the PR. Patch and merge
  escalations write their strings to the PR record's `blockedReason` only.
- **Tasks:** parse `.blockedReason`. No `.note` fallback is needed.

<!-- reason-codes:start (generated: bun run generate:unblock-table) -->
| Origin phase | pattern (substring match) | code | field(s) to check |
|---|---|---|---|
| **dev-task** | `implementation_blocked_after_model_escalation` | `implementation_blocked` | task: `blockedReason` |
| **dev-task** | `requirements_not_met` | `requirements_not_met` | task: `blockedReason` |
| **dev-task** | `pr_creation_failed` | `pr_creation_failed` | task: `blockedReason` |
| **dev-task** | `ci_max_retries_exhausted` | `ci_max_retries_exhausted` | task: `blockedReason` |
| **dev-task** | `pattern_violations` (historic; dev-task no longer writes it) | `pattern_violations` | task: `blockedReason` |
| **patch** | `merge-conflict` (resolution blocked) | `merge_conflict` | task: `blockedReason` |
| **patch** | `second-round disagreement` (reviewer vs. automated fix, blocked) | `review_disagreement` | task: `blockedReason` |
| **patch** | `structurally unfixable` (finding requires a write under `{% include config-root %}/**`, which {% include config-root-blocker-cli %} — blocked on the first round) | `structurally_unfixable` | task: `blockedReason` |
| **patch** | `withheld for privacy` (a review finding was rewritten for privacy; patch never sees the original — see "Withheld-finding blocks" below) | `withheld_for_privacy` | task: `blockedReason`; PR: `blockedReason` |
| **patch** | `review-finding fix blocked` | `review_finding_fix_blocked` | task: `blockedReason` |
| **patch** | starts with `main_red:` (the PR's CI failure is inherited from a red base branch — nothing for patch to fix on the PR; `blockedReason` is `main_red: {base} @ {main-sha} is failing {signature}`) | `main_red` | task: `blockedReason`; PR: `blockedReason` |
| **patch** | starts with `external_ci:` (the PR's CI failure has a cause outside the repo; `blockedReason` is `external_ci: {check} — {cause}`) | `external_ci` | task: `blockedReason`; PR: `blockedReason` |
| **patch** | starts with `ci_flaky:` (a possibly intermittent failure was rerun once at this head commit and failed again; `blockedReason` says it was retried) | `ci_flaky` | task: `blockedReason`; PR: `blockedReason` |
| **patch** | `CI-fix blocked` | `ci_fix_blocked` | task: `blockedReason` |
| **patch** | starts with `ci_needs_human:` (repo-declared CI escalation from the base branch's `.shipwright/ci-escalations.json`; the text after the prefix is the repo's remedy — see "`ci_needs_human:` blocks (patch)" in Step 6b) | `ci_needs_human` | task: `blockedReason`; PR: `blockedReason` |
| **merge** | `Post-merge CI failed` | `post_merge_ci_failed` | task: `blockedReason`; PR: `blockedReason` |
| **merge** | `Squash merge failed` | `squash_merge_failed` | task: `blockedReason`; PR: `blockedReason` |
| **merge** | `Merge blocked by branch protection` (a self-review APPROVE does not satisfy the required-review rule — a human adds a real approval or configures a ruleset bypass actor before retry) | `branch_protection` | task: `blockedReason`; PR: `blockedReason` |
| **dispatch gate** | starts with `gate:` — exact format is `` gate: ${phase} missing ${types} (${n} consecutive misses; no further automatic attempt) `` — written by the required-dispatch gate in `enforce` mode on the second consecutive miss; `${phase}` is `review` or `dev-task`, `${types}` the comma-separated required dispatch types the run never made | `gate` | task: `blockedReason`; PR: `blockedReason` |
| **spin-detection — skip-count (`recordSkip`)** | starts with `Auto-blocked after` and contains `consecutive skips` — exact format is `` Auto-blocked after ${N} consecutive skips (dispatched but found nothing to do) `` — tracked via `skipCount`; **not task-only** — `Task` and `PullRequest` each carry their own `skipCount`/`lastSkippedAt` (`task-store/prisma/schema.prisma`) and `PullRequestService.recordSkip()` produces this identical blockedReason string on a PR-only record (no linked task), just like `TaskService.recordSkip()` does on a task — distinct from (though similarly named to) the PR CI-failure-streak variant below | `skip_spin` | task: `blockedReason`; PR: `blockedReason` |
| **spin-detection — PR CI-failure streak (`patch()`/`ciFailureSignature`)** | starts with `Auto-blocked after` and contains `consecutive patch cycles hitting the same CI failure` — exact format is `` Auto-blocked after ${N} consecutive patch cycles hitting the same CI failure (${signature}) `` — PR-only, tracked via `consecutiveCiFailureCount` on the PR record (a distinct counter from task-side `skipCount`); `POST /prs/:id/unblock` (Step 6b) resets the streak counter and signature along with the block, so the next patch cycle starts a fresh streak | `ci_streak` | PR: `blockedReason` only |

Codes with no row above: `patch_no_progress`, `orphaned`, `invalid_task`, `precondition_missing`, `plan_contradiction`, `methodology_failed`, `needs_plan`, `api_call_failed`, `access_required`, `needs_review`, `post_merge_ci_pending`, `post_merge_deploy_failed`, `superseded`, `contract_change_gate`, `needs_decision`, `quality_gate_failed`, `policy_guard`, `waiting_on_dependency`, `human_in_progress`, `patrol_reopen`, `other`. `other` is for a reason no code covers.
<!-- reason-codes:end -->

If neither field matches any pattern above (both empty, or genuinely unrecognized text),
present it as **unknown origin phase** — do not guess which phase set it. Never crash on an
unmatched reason.

---

## Step 5: Present Each Blocked Item

Present **one item at a time**, concise enough for one phone screen (this often runs in Slack).
Layout: a headline saying what is blocked, at most 3 bullets of evidence, a link for detail, and
the ask **last** with numbered options:

```
🚫 {task-id or org/repo#pr} — {title}: blocked in {origin phase}
• {blockedReason, trimmed to one line}
• Blocked {blockedAt}{; PR {task.pr}, if any}
• {one more evidence bullet only if it changes the decision}
Details: {PR URL or task link}

1 retry — clear the block, return it to the pipeline
2 redirect — edit description/acceptance criteria, then retry
3 abandon — cancel it (blockedReason kept as history)
```

Origin phase is one of: dev-task | patch | merge | dispatch gate | spin-detection — skip-count |
spin-detection — PR CI-failure streak | unknown origin phase. Never print more than 3 evidence
bullets; the link carries the rest. PR-only records and blocked-PR items have no description to
edit, so omit option 2 for them (offer 1 retry / 2 abandon, renumbered).

Accept the number or the word. Wait for the human's answer before acting. Skip an item entirely if the human says so (no
action taken, move to the next).

---

## Step 6: Act on the Human's Choice

Each retry is a single call — the task-store picks the destination and resets all the
counters atomically, so there is no follow-up PATCH or reset step:

- **Task** → `POST /tasks/:id/unblock`. With no body the target is inferred (no `pr` →
  `pending`; PR open → `pr_open`; PR merged → `merged`); pass `{"to": "..."}` only to override
  (`pending`, `pr_open`, `merged`, `deployed`, `released`). Do **not** use `/release` — it
  resets to `'pending'`, which would let `dev-task` open a duplicate PR. Returns `409` if the
  task isn't currently `status: 'blocked'`, or if its PR was closed without merging and no
  `to` was given.
- **PR-only record** (no linked task) or **blocked-PR item** (linked tasks, none blocked) →
  `POST /prs/:id/unblock`. Returns `409` if the PR isn't currently blocked.

**Retry clears both the PR and its linked tasks.** Unblocking through either endpoint also clears the other side:
`POST /tasks/:id/unblock` clears a blocked linked PR record, and `POST /prs/:id/unblock`
unblocks every blocked task linked to that PR (all tasks of a bundle). So one retry on a
bundle PR can clear its sibling tasks too. Before presenting the next item for the same PR,
re-check its status and skip it if it is already cleared.

### 6a. Retry — task

```bash
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID/unblock" | jq .
```

To override the inferred destination:

```bash
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID/unblock" \
  -d '{"to": "pending"}' | jq .
```

### 6b. Retry — PR-only record or blocked-PR item

```bash
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_ID/unblock" | jq .
```

**Dispatch-gate blocks.** For an origin of `dispatch gate`, show the gate reason as the first
evidence bullet: the phase and the missing dispatch types parsed from `blockedReason`
(`gate: {phase} missing {types} ...`), for example `review missing shipwright:code-reviewer`.
Before retrying, tell the human the run twice finished without those dispatches, and that a
retry gives the phase another attempt. Unblocking does not reset the miss count, so a single
further miss re-blocks the item. The first miss does not block the PR (the review is withdrawn or a retry prompt is
sent), so only second-miss blocks appear in this list.

**Withheld-finding blocks (patch).** For `withheld for privacy`, show the original text only when a
person is running this command in their own interactive terminal session. When it runs as an agent (for
example from Slack or a cron: `SLACK_CHANNEL_ID` is set) do not read it; say "the original is shown only
in a person's own terminal session" instead, because the reply would carry it. The task store does not
refuse this read for agent tokens, so this check is the only guard. In a person's session, look it up
before presenting: `GET $SHIPWRIGHT_TASK_STORE_URL/prs/{PR_RECORD_ID}/review-passes?commitSha={reviewed commit}`
and take the `originalText` of each finding in the returned `passes[].findings[]`, with its `file` and
`line`. Show them as the evidence bullet (`{file}:{line} — {originalText}`), for the human only. When no
pass or no `originalText` is stored, say "no original text is stored for this commit". Never post the
original text to the PR, a comment, a commit or a task. Tell the human to fix it directly or reply on the
pull request, then resolve each withheld thread before retrying: patch matches any unresolved thread
carrying the fixed text, so a retry with one still open blocks again. A review body cannot be resolved,
so for each review whose body carries the fixed text, record it as handled when the human retries.
The entry closes the whole review body, not just the withheld finding: patch stops counting every
other finding in that body, and has already stopped fixing them. Tell the human this, and have them
confirm the other findings in that body are handled first; record the entry only after they confirm:
`POST $SHIPWRIGHT_TASK_STORE_URL/prs/{PR_RECORD_ID}/findings` with
`{"ref": "{review.commit.oid}@{review.submittedAt}", "disposition": "resolved", "source": "review", "evidence": "withheld finding handled by a person"}`
(full commit SHA; the evidence never quotes the original). Tell the human it was recorded. Patch skips
review bodies with a `resolved` entry for their ref, so the retry does not block on them again.

**`main_red:` blocks (patch).** Before retrying, tell the human to confirm the base branch is
green again (the sha and failing jobs are named in `blockedReason`), then refresh CI — re-run
the failed checks or update the PR branch onto the new base. Retrying while `main` is still
red just re-blocks the PR on the next patch cycle.

**`external_ci:` and `ci_flaky:` blocks (patch).** Before retrying, tell the human to fix the cause
named in `blockedReason` (external service, credential, or flaky check) and rerun the failed check
until it is green. Patch rechecks the failure on the next cycle. For `ci_flaky:`, the single rerun at
this head commit is already spent (recorded as a `ci-retry:` finding), so retrying at the same commit
without a green rerun or a new commit re-blocks with a reason saying it was already retried.

**`ci_needs_human:` blocks (patch).** Retrying alone does not fix this block: the repo declared that
CI needs a human, and patch (`references/patch/guards-ci.md`) re-blocks on the next cycle unless the
remedy was followed. Show the remedy text from `blockedReason` to the human and follow it before
offering retry.

When the remedy asks for missing downstream tasks (the contract-change pairing gate):

1. Check whether the change is a real contract break (breaking if a consumer could break).
2. **Real break:** plan the consumer tasks exactly as plan-session's "Contract-change pairing" step
   does, including its `@released` verification and plain-edge fallback. Then retry.
3. **False positive:** propose a fix to the gate's classifier in the gate's repo. Do not retry until
   it lands.

Before retrying after either path, tell the human to refresh CI: re-run the failing gate check (or
push a new commit) and wait for green. Patch re-matches the failing job log against the base
`.shipwright/ci-escalations.json`, so retrying with the same failed run re-blocks the PR.

### 6c. Redirect

Ask the human what to change in the description and/or acceptance criteria. PATCH those
fields first:

```bash
curl -sf -X PATCH \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID" \
  -d "$(jq -n --arg desc "$NEW_DESC" --argjson ac "$NEW_AC_JSON" \
    '{description: $desc, acceptanceCriteria: $ac}')" | jq .
```

Then run the **same retry logic as above** (6a)
against the now-updated task. Redirect has no PR-only variant — a PR-only blocked record
has no description/acceptanceCriteria to edit; offer only retry/abandon for those.

### 6d. Abandon

Task-only (PR-only records have no `status` field to cancel — abandon a PR-only record via
its linked repo/PR directly on GitHub, or simply leave it blocked; this command does not
force an action). Set `status: 'cancelled'`. **Preserve `blockedReason` as-is — do not
clear it.** It becomes a historical note of why the item was abandoned.

```bash
curl -sf -X PATCH \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID" \
  -d '{"status": "cancelled"}' | jq .
```

---

## Step 7: Confirm

After acting on an item, print a one-line confirmation and move to the next item:

```
✓ {task-id or org/repo#pr}: {retried → {status} | retried → unblocked | redirected → retried | abandoned}
```

Once every discovered item has been triaged (or explicitly skipped), print a final summary:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
UNBLOCK TRIAGE COMPLETE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Retried:    {n}
Redirected: {n}
Abandoned:  {n}
Skipped:    {n}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```
