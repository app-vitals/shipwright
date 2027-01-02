# Push, PR, and CI gate (Steps 9–9b)

Mechanics for `skills/dev-task/SKILL.md`.

## Push and PR
Pre-push: `GET /verification-checks?taskId={id}&limit=1`; empty → record outcomes now (never blocks).
Existing open PR for the branch (bundled task) → push adds commits; skip creation. If there is a **Pattern check** note, or
the body carries an earlier one, save the current body (`gh pr view N --json body --jq .body`) to the body file below and run
`gh pr edit N --body-file ...`. Keep the existing body. The post-check covers the whole branch, so replace an earlier
**Pattern check** bullet with the new note, or remove it when there is nothing to report. A failed edit never blocks.
Otherwise write the body to `/tmp/shipwright-pr-body-{task-id}.txt` (task id
in the path; `/tmp` is shared across worktrees), run `gh pr create --title ... --body-file ...`, then remove the file.
Do not create or pass any label: the agent PR reconciler applies the `shipwright` label from the task record and is the only cron (`cron:<id>`) labeler. No heredocs in
the command string (they defeat permission glob matching).

Body layout (skimmable, no narrative of the agent's process): a bottom line first (1-2 lines: what changed and why), then
bullets — **What changed**, **Risk** (incl. breaking changes and follow-ups), **What to check**, **Tests**. List acceptance
criteria only as a compact met/unmet line.

Add a **Pattern check** bullet only when there is something to report from the Step 8 post-check: each leftover violation
as pattern id and `file:line` (never the matched snippet), or the load error with repo-relative paths.

## PR failure cleanup
PR creation fails after 2 retries → close orphaned PRs on the branch, delete the remote branch, remove the local branch,
print a cleanup summary, PATCH `{"status":"blocked","blockedReason":"pr_creation_failed","reasonCode":"pr_creation_failed"}`.

## CI gate
1. `gh pr view N --json mergeStateStatus`. `DIRTY` → fix loop (merge `origin/main`, resolve, push). On `BEHIND` dev-task takes no
   action (`patch` handles it); merge main only to resolve a real conflict. Request only `mergeStateStatus` (and `headRefOid` if
   needed) here. Adding `statusCheckRollup` to the `--json` field list fails the whole call with the same 403
   `Resource not accessible by integration` that step 2 warns about for `gh pr checks`. CI state comes only from the step 2
   Actions API loop.
2. Poll with the Actions API, never `gh pr checks` (it fails with 403 `statusCheckRollup` on some installations, and right after a
   push it prints `no checks reported` before any workflow registers, which does not mean no CI). Use one foreground Bash call
   with `timeout: 600000` and no `sleep N; cmd` prefix (the harness blocks that form; 41 sessions hit it): a `for i in $(seq 1 20)`
   loop querying `RUNS=$(gh api "repos/$REPO/actions/runs?head_sha=$HEAD_SHA&per_page=20" --jq .workflow_runs)` (an array, as
   `is-ci-green.ts` requires), breaking when the list is empty
   after 3 polls (~60 s) or all runs are completed, with `sleep 30` inside the loop body after the check. Then judge with
   `bun run "../../../scripts/is-ci-green.ts" "$RUNS"`. Never use a scheduled wakeup (same heartbeat/reaper reason as
   `pre-ship-checks.md`, AGH-1.1). Judge the highest `run_number` per `workflow_id`. Only an empty list after 60 s means
   `⏭ No CI checks configured`. Never PATCH `pr_open` before the loop finishes. Poll timeout counts as failure.
3. On failure collect per-job results and `gh run view {id} --log --failed | tail -200` (fall back without `--failed`);
   record `ci_checks` and a ≤100-char `ci_failures` line.
4. Fix loop: max 6 attempts; each a fresh `general-purpose` subagent (`wait_agent` on the spawned agent (for a fan-out, one `wait_agent` on all targets; re-wait on a timeout until every agent is final; the child's final message is its result)) given the logs, the PR diff,
   and numbered prior attempts ("try a different approach"); it fixes, validates, commits `fix: ...`, pushes. Re-check merge
   state and CI after each.
5. Exhausted → print `CI GATE FAILED`, run PR failure cleanup, PATCH `{"status":"blocked","blockedReason":"ci_max_retries_exhausted","pr":N,"reasonCode":"ci_max_retries_exhausted"}`.
