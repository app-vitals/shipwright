---
name: error-resolve
description: "Read error PatrolFindings and each linked task's current status from the task store (required --repo), and resolve the corresponding issue in the error-tracking provider (Sentry by default) once its gating task has reached deployed/done. Never resolves on merged, released or pr_open. The one exception is an error quiet for 14 days with no active task, closed as went quiet. Flags: --repo org/repo (required), --cron ID, --dry-run (print what would resolve without calling the provider or writing the store)."
---

# Error Resolve

Read the repo's error `PatrolFinding`s that `/error-fix` linked to a task (`taskId`), look up
each linked task's **current** status in the task store, and call the provider's `resolveIssue`
(see `scripts/error-patrol/provider.ts`) only for issues whose gating task has reached `deployed` or `done`. This skill makes
**no code changes** and queues no tasks; it mutates provider issue state and, after a successful
resolve, the finding's status in the store. It reads and writes no repo path and no local state
file.

An error is resolved only after a deployed fix (Steps 1-7), with one exception: an error with no
new event for 14 days and no active task is resolved and recorded as went quiet, never as fixed
(Step 7.5). The provider reopens it if it returns, and the next `/error-scan` opens it at once.
This works for every provider and needs no provider setting.

## Patrol contract

- **Goal:** `error-patrol`: new and regressed errors are triaged.
- **Scan:** `error-scan`. Changes no code.
- **Fix:** `error-fix`, `error-resolve`: the first queues routed tasks, the second resolves each issue once its task is deployed or done.
- **Ratchet metric:** None.
- **Readiness check:** e.g. `no-untriaged-error-7d`, `no-untriaged-error-2d`.

---

## Setup: Parse Arguments

- `--repo org/repo` — **required**. If missing or not `org/repo`, print and stop:
  ```
  Usage: /error-resolve --repo org/repo [--cron ID] [--dry-run]
  Error: --repo is required.
  ```
- `--cron ID` — the system-cron id (default `error-patrol`), used as `CRON_ID`.
- `--dry-run` — check readiness and print what would resolve; no provider call, no store write.

---

## Step 0: Preconditions

1. `SHIPWRIGHT_TASK_STORE_URL` and `SHIPWRIGHT_TASK_STORE_TOKEN` must be set; otherwise print
   `error-resolve requires SHIPWRIGHT_TASK_STORE_URL and SHIPWRIGHT_TASK_STORE_TOKEN to be set.
   Invoke {% cmd shipwright:task-store %} for setup instructions. Skipping resolve.` and stop.
2. The error-tracking provider's credentials must be set (the provider is selected from them;
   for Sentry see "Sentry provider" below); otherwise print
   `error-resolve requires error-tracking provider credentials to be set in the environment.
   Skipping resolve.` and stop.
3. Never print a provider token or `$SHIPWRIGHT_TASK_STORE_TOKEN`, never write either to a
   file, and never echo the literal organization value.

---

## Step 1: Read the Finding-to-Task Links

```bash
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/patrol-findings?cronId=$CRON_ID&repo={url-encoded-repo}&status=open&limit=200" | jq '.findings'
```

Page with `nextCursor` until exhausted. Keep findings whose `taskId` is non-null; the provider
issue id is the finding's `fingerprint`. If none, print `No linked error findings for {repo}.
Nothing to resolve.` and continue at Step 7.5.

---

## Step 2: Gating Task

Each finding links one task (`taskId`): the primary fix task, or the companion for a pure-noise
issue (`/error-fix` links the primary whenever one exists). That linked task is the gate. A
companion task of an issue that also has a primary never gates resolution.

---

## Step 3: Read the Task Status from the Store

**Always a live lookup, before any provider action.** The finding stores only the task id.

```bash
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/{taskId}"
```

- **200** — record `status` and `metadata.errorPatrol.memberIssueIds` (if any).
- **404** — `missing`: not ready. Continue.
- Other non-2xx — `lookup failed`: not ready, retried next run. Continue.
- `cancelled` — not ready (the fix was abandoned, not shipped); recorded distinctly.

---

## Step 4: Decide Readiness

An issue resolves only when its gating task is `deployed` or `done`. `deployed` and `done` are the only resolving statuses
for a fix; the one exception to resolving only after a deployed fix is the Step 7.5 quiet close.
`merged`, `released` and `pr_open` never resolve: `released` means a library was published, and a published library does not change a running service until a consumer deploys it. Every other status is also not ready.
Every non-ready issue is
left untouched: no provider call and no store write.

**Cluster members.** A ready gating task resolves **every** issue in its
`metadata.errorPatrol.memberIssueIds` (the confirmed cluster, including the survivor's own
issue id), not only the finding's issue. When `memberIssueIds` is absent or empty, fall back to
the finding's own issue id (one issue, as before). Members resolve only at `deployed`/`done`,
exactly like a single issue; nothing resolves earlier. `issuesToResolve` in
`scripts/error-patrol/cluster.ts` computes the list. A member that later regresses refiles as
a new issue; `/error-fix` hints it back to the survivor if the survivor is still open.

---

## Step 5: Dry-Run Output (if --dry-run)

Run Step 7.5 with `--dry-run`, then print and stop; no issue is resolved, no store write:

```
ERROR RESOLVE — DRY RUN ({repo})
Would resolve {N}: <issue_id> — task {task_id} status={deployed|done}
Not yet ready {N}: <issue_id> — task {task_id} status={status}
Missing/cancelled {N}: <issue_id> — task {task_id} ({missing|cancelled})
Would close as went quiet {N}: <issue_id>
```

---

## Step 6: Resolve in the Provider

For each ready issue (for a cluster survivor, each id in its member list, one call per id):

Run `bun "{% plugin_root %}/scripts/error-patrol/cli.ts" resolve --issue "$ISSUE_ID"` (wraps the provider's `resolveIssue`; exits non-zero on
failure). Success (exit 0) means the provider confirmed the issue is
resolved (for Sentry, see "Sentry provider" below). Otherwise record
the failure (issue id, HTTP status) and leave that finding untouched for a retry; continue with
the rest.

---

## Step 7: Mark the Finding Resolved (Only After a Successful Resolve)

Only after Step 6 succeeded for an issue (each cluster member separately), set its finding to `resolved` in the store so the
next `/error-scan` detects a later reappearance as a regression:

```bash
curl -sf -X POST -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/patrol-findings/batch" \
  --data '{"cronId":"'"$CRON_ID"'","repo":"'"$REPO"'","findings":[{"fingerprint":"<issue id>","status":"resolved"}]}'
```

A member with no finding in the store (never recorded, or already resolved) needs no write.

**Reliability findings** (fingerprint starts with `reliability-`; Step 6 resolves them without a
provider call) need two more things. `"taskId":null` clears the link, so a recurrence is filed
again, and `detail.resolvedAt` stops data from before the fix reopening it; later data still can. The store
replaces `detail`, so send the Step 1 finding's whole `detail` with `resolvedAt` added. Use this
write in place of the one above, with `FINDINGS` holding the Step 1 `findings` array as JSON and
`ISSUE_ID` the fingerprint:

```bash
jq --arg cron "$CRON_ID" --arg repo "$REPO" --arg id "$ISSUE_ID" \
  --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{cronId: $cron, repo: $repo, findings: [.[] | select(.fingerprint == $id)
    | {fingerprint, status: "resolved", "taskId":null, detail: (.detail + {resolvedAt: $at})}]}' \
  <<<"$FINDINGS" |
curl -sf -X POST -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/patrol-findings/batch" --data-binary @-
```

---

## Step 7.5: Close Quiet Errors

The rule is `scripts/error-patrol/quiet-close.ts`; run it after the fixed issues are resolved:

```bash
bun "{% plugin_root %}/scripts/error-patrol/cli.ts" quiet --repo "$REPO" --cron "$CRON_ID"
```

A dry run adds the flag (`quiet --repo "$REPO" --cron "$CRON_ID" --dry-run`), which lists
`wouldClose` and changes nothing.

It reads a fresh provider listing and closes an issue only when its last event is 14 days old or
more and no task for it is active (any status but `cancelled`; `deployed`/`done` go through the
fixed path above). An issue the listing does not hold is left alone. It closes at most 20 per
run, longest quiet first, and writes each finding `resolved` with `detail.closedAs:
"went_quiet"` and no `taskId` (so `/error-fix` files it again if it returns) only after the
provider call succeeds. It prints `closed`, `failed`, `unrecorded`
and `deferred`. A non-zero exit means the run could not finish: note it in the summary and carry
on.

---

## Step 7.6: Record the Run

Record one run with `cron-run-recorder.ts record --cron "$CRON_ID" --repo "$REPO" --commit
"$(git rev-parse HEAD)" --result "$RESULT"` where `$RESULT` (a temp file outside the repo) is
`{"outcome":"ok"|"no_op","metrics":{"resolved":N,"quiet_closed":N,"quiet_deferred":N,"not_ready":N,"missing":N,"lookup_failed":N,"sentry_failed":N}}`.
`resolved` counts fixed issues only; quiet closes are counted in `quiet_closed`, and their
failed provider calls in `sentry_failed`.
If the store write fails after a successful provider resolve, log it and do not try to unresolve
in the provider; a later run's redundant resolve is harmless.

---

## Step 8: Print Summary

```
ERROR RESOLVE — {repo}: {R} resolved, {Q} closed as went quiet, {N} not yet ready, {M} missing/cancelled, {L} lookup failed, {F} provider call failed
{One line per resolved issue: <issue_id> — task {task_id} reached {deployed|done}}
```

Stop after printing.

---

## Sentry provider (default)

Sentry-specific details, implemented in `scripts/error-patrol/sentry.ts`:

- **Credentials:** `SENTRY_ORG` and `SENTRY_AUTH_TOKEN` must be set; `SENTRY_BASE_URL` is
  optional and defaults to `https://sentry.io` (self-hosted or regional hosts).
- **Step 6 resolve:** `PUT {SENTRY_BASE_URL}/api/0/organizations/$SENTRY_ORG/issues/{issue_id}/`
  with `Authorization: Bearer $SENTRY_AUTH_TOKEN` and body `{"status": "resolved"}`. Success
  requires a 2xx **and** a response body whose `status` is `"resolved"`.

---

## Datadog provider

Used when `DD_API_KEY` and `DD_APP_KEY` are set and the Sentry credentials are not (optional
`DD_SITE`, default `datadoghq.com`). Step 6 resolves via
`PUT /api/v2/error-tracking/issues/{id}/state`, which needs an Application Key with the
`error_tracking_write` scope; see `/error-scan` for setup.

---

## Error Handling

- **Missing env vars**: Step 0 — print and stop, touch nothing.
- **No linked findings**: Step 1 — continue at Step 7.5.
- **Task 404/cancelled/lookup failure**: Step 3 — not ready, run continues.
- **Provider call fails**: Step 6 — finding untouched, retried next run.
- **Store write fails after a resolve**: Step 7 — log, never reverse the provider resolve.

---

## Constraints (Do Not Violate)

- **`--repo` is required** — no fallback to the current directory.
- **Always a live task-store lookup** for the gating task before any provider action.
- **A cluster resolves all its members** (`memberIssueIds`), and only at `deployed`/`done`.
- **Only `deployed`/`done` resolves a fix.** `merged`, `released` and `pr_open` — and every other
  status — never do. The one exception is the Step 7.5 quiet close (no event for 14 days, no
  active task), recorded as went quiet, never as fixed. Run it only through the script.
- **Never write the store before the provider call succeeds.**
- **Store only** — no repo path and no local state file is read or written.
- **Never log or persist a provider token (for Sentry, `$SENTRY_AUTH_TOKEN`; for Datadog, `$DD_API_KEY` or `$DD_APP_KEY`) or `$SHIPWRIGHT_TASK_STORE_TOKEN`.**
- **No code changes, no task queueing.**
- **`--dry-run` mutates nothing.**
- **One failure doesn't abort the run.**
