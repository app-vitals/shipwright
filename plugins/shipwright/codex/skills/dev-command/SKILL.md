---
name: dev-command
description: Execute a command-kind task from the task store by id — run the command(s) in its description as written, then mark it done
---

# Dev Command

Given a task id, fetch a `kind: "command"` task, run the slash command(s) in its `description`
exactly as written, and mark it done. Nothing here produces a diff, so there is no branch, review
or merge phase. Run autonomously; the only stop is a failed required call.

Fetch/claim mechanics are shared with dev-task:
[task-lifecycle.md](../../../codex/references/dev-task/task-lifecycle.md).

## Arguments

`task-id` is **required**. With no arguments, respond `[silent]` and stop — no task-store queries.

## Step 1: Fetch & Validate Task

`GET $SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}` per the "Fetch" section of task-lifecycle.md. 404 →
print and stop. Only `pending` or `in_progress` (already claimed) are workable; any other status →
stop. A `pending` task whose dependencies are unsatisfied is deferred per the "Dependency check"
section, without claiming. An empty `description` → PATCH `status: blocked`,
`blockedReason: missing_command`, `reasonCode: invalid_task`, stop.

## Step 2: Claim

`POST /tasks/{id}/claim` with body `{claimedBy}` = `${SHIPWRIGHT_AGENT_ID:-local}` (skip if already
`in_progress`). 200 → continue; 409/404 → `[silent]`, stop. See the "Claim" section of
task-lifecycle.md.

## Step 3: Run the Command(s)

Treat `description` as the command, not a spec. Run it verbatim, without paraphrasing, adding
flags or substituting arguments:

- **Single command** (`$shipwright:error-scan --repo org/repo`): invoke it via the `$<skill>` mention
  (or an Agent dispatch with `wait_agent` on the spawned agent (for a fan-out, one `wait_agent` on all targets; re-wait on a timeout until every agent is final; the child's final message is its result) if it is not a skill).
- **Chained commands** (one per line or separated by `&&`/`then`, e.g. error-patrol's
  `/error-scan`, `/error-fix`, `/error-resolve` sequence): run them in the written order, each to
  completion before the next. A failed command stops the chain; later commands do not run.

Heartbeat (`POST /tasks/{id}/heartbeat`) between chained commands. Always foreground: the process
exits when this turn ends, so a background dispatch is never awaited. A command in the description is written as `/plugin:name args`; invoke each one as `$plugin:name args`, the same plugin and name with its arguments unchanged (`/shipwright:error-scan --repo org/repo` runs as `$shipwright:error-scan --repo org/repo`). The task store text is read inside this turn, so nothing translates it for you.

## Non-retryable failures

If a required call (a task-store endpoint, or any call a command in the description makes) fails
non-retryably, apply the guard unchanged:
[non-retryable-failures.md](../../../codex/references/dev-task/non-retryable-failures.md).
PATCH `status: blocked` with a `blockedReason` naming the endpoint and status and `reasonCode`
`api_call_failed`, release the claim,
print `BLOCKED: {id} — {reason}` and stop. Retryable failures (timeouts, 408/429, 5xx) are
retried, not blocked. Never leave the task `in_progress` with only a prose explanation.

## Step 4: Complete

After every command has succeeded:

```bash
CODE=$(curl -s -o /tmp/task_complete.json -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/{id}/complete")
```

`POST /tasks/{id}/complete` sets `status=done` and `completedAt`. A non-2xx response is handled by
the guard above (non-retryable) or retried (retryable); never report success without a 2xx.

## Step 5: Handoff

Print `DONE: {id}`: a headline naming the command(s) run, plus at most 3 bullets of outcome.
Format as in [handoff.md](../../../codex/references/dev-task/handoff.md), minus the link line.
