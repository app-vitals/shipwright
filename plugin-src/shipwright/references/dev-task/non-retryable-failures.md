# Non-retryable failure guard (Steps 1–10)

Mechanics for `skills/dev-task/SKILL.md`, "Non-retryable failures". Same intent as
`references/escalation-pattern.md`: a task left `in_progress` after an explanation in
prose is re-dispatched by the loop forever, so flag it `blocked` first, then stop.

## Retryable vs non-retryable
A required call is any call a step cannot proceed without: task-store endpoints, `gh`/GitHub API,
`git push`, and any script or endpoint the task description names.

- **Non-retryable** (block): a persistent `401` or `403`; `404` on an endpoint the task requires
  (as opposed to a missing task); any other `4xx` a retry cannot change (except `408`/`429`); a
  required script exiting with a permission/authorization error. "Persistent" means the same
  failure after one retry.
- **Retryable** (do not block): network errors, timeouts, `408`, `429`, and `5xx`. Retry with
  backoff (up to 3 attempts); if still failing, fall through to the step's own failure handling.
- Failures with their own contract keep it: CI failures (Step 9b), `409` on claim (Step 2),
  verification-check records (Step 8, never block the push).

## Slash-command (SC-*) tasks
System-cron tasks (id prefix `SC-`) carry a command, not a spec, in `description`. The guard
applies identically: if the command's required call fails non-retryably, block the task. Do not
mark it `pr_open`/done on prose alone, and do not skip the guard because there is no diff.

## Sequence
1. Build the reason: `{METHOD} {endpoint} returned {status}` (e.g. `GET /prs/claim returned 403`).
   For a script, `{script} failed: {status or exit code}`. Never include token values.
2. PATCH the task (capture the HTTP code; if the PATCH itself fails, print a warning and continue):
   ```bash
   curl -s -o /dev/null -w '%{http_code}' -X PATCH -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     -H 'Content-Type: application/json' "$SHIPWRIGHT_TASK_STORE_URL/tasks/{id}" \
     -d "$(jq -n --arg r "$REASON" '{status:"blocked", blockedReason:$r, reasonCode:"api_call_failed"}')"
   ```
   If the failing call was the task store itself and the PATCH cannot succeed, print the reason and stop.
3. `POST /tasks/{id}/release` to drop the claim.
4. Print `BLOCKED: {id} — {reason}` and stop. Do not continue to later steps.
