# Push, PR, and CI gate (Steps 9–9b)

Mechanics for `commands/dev-task.md`.

## Push and PR
Pre-push: `GET /verification-checks?taskId={id}&limit=1`; empty → record outcomes now (never blocks).
Existing open PR for the branch (bundled task) → push adds commits; skip creation.
Otherwise write the body to `/tmp/shipwright-pr-body-{task-id}.txt` (task id
in the path; `/tmp` is shared across worktrees), run `gh pr create --title ... --body-file ...`, then remove the file.
Immediately after the PR is created or reused (before the CI gate), record it on the task. In one Bash call, set
`PR_CREATED_AT=$(date -u +"%Y-%m-%dT%H:%M:%SZ")` and then PATCH `{"pr":N,"prCreatedAt":"$PR_CREATED_AT"}` with no `status` field
(the task stays `in_progress`); shell variables do not carry between Bash calls, so the assignment must be in the same call as
the PATCH. This way a block or crash before Step 10 never leaves an open PR with `pr: null`. A non-2xx here is logged and does
not stop the run; Step 10 PATCHes `pr` again.
Then, still before the CI gate, record the PR's commit count at open. Read the total, not a listed `commits` array (it is capped):
`COUNT=$(gh api repos/{org}/{repo}/pulls/N --jq .commits)`. The PullRequest row may not exist yet (it is otherwise
created by the Step 10 `pr_open` PATCH, `POST /prs/claim` or the census), so ensure it first with
`POST /prs/census` body `[{"repo":"{org}/{repo}","prNumber":N,"state":"open"}]` (an idempotent upsert that never touches claim,
review or phase fields) and take the id from `jq -r '.prs[0].id // empty'` on its response, then `PATCH /prs/{id}`
`{"commitsAtOpen":COUNT}`. Commits pushed later by the CI fix loop are not
part of this count. Skip the write when the id or count is empty; a missing record, empty count or failed write prints
`⚠ commitsAtOpen not recorded` and never blocks PR creation or the CI gate.
Do not create or pass any label: the agent PR reconciler applies the `shipwright` label from the task record and is the only cron (`cron:<id>`) labeler. No heredocs in
the command string (they defeat permission glob matching).

Body layout (skimmable, no narrative of the agent's process): a bottom line first (1-2 lines: what changed and why), then
bullets — **What changed**, **Risk** (incl. breaking changes and follow-ups), **What to check**, **Tests**. List acceptance
criteria only as a compact met/unmet line.

## PR failure cleanup
PR creation fails after 2 retries → close orphaned PRs on the branch, delete the remote branch, remove the local branch,
print a cleanup summary, PATCH `{"status":"blocked","blockedReason":"pr_creation_failed"}`.

## CI gate
1. `gh pr view N --json mergeStateStatus`. `DIRTY` → fix loop (merge `origin/main`, resolve, push). On `BEHIND` dev-task takes no
   action (`patch` handles it); merge main only to resolve a real conflict.
2. Poll with the Actions API, never `gh pr checks` (it fails with 403 `statusCheckRollup` on some installations, and right after a
   push it prints `no checks reported` before any workflow registers, which does not mean no CI). Use one foreground Bash call
   with `timeout: 600000` and no `sleep N; cmd` prefix (the harness blocks that form; 41 sessions hit it): a `for i in $(seq 1 20)`
   loop querying `RUNS=$(gh api "repos/$REPO/actions/runs?head_sha=$HEAD_SHA&per_page=20" --jq .workflow_runs)` (an array, as
   `is-ci-green.ts` requires), breaking when the list is empty
   after 3 polls (~60 s) or all runs are completed, with `sleep 30` inside the loop body after the check. Then judge with
   `bun run "${CLAUDE_PLUGIN_ROOT}/scripts/is-ci-green.ts" "$RUNS"`. Never use a scheduled wakeup (same heartbeat/reaper reason as
   `pre-ship-checks.md`, AGH-1.1). Judge the highest `run_number` per `workflow_id`. Only an empty list after 60 s means
   `⏭ No CI checks configured`. Never PATCH `pr_open` before the loop finishes. Poll timeout counts as failure.
3. On failure collect per-job results and `gh run view {id} --log --failed | tail -200` (fall back without `--failed`);
   record `ci_checks` and a ≤100-char `ci_failures` line.
4. Fix loop: max 6 attempts; each a fresh `general-purpose` subagent (`run_in_background: false`) given the logs, the PR diff,
   and numbered prior attempts ("try a different approach"); it fixes, validates, commits `fix: ...`, pushes. Re-check merge
   state and CI after each.
5. Exhausted → print `CI GATE FAILED`, run PR failure cleanup, PATCH `{"status":"blocked","blockedReason":"ci_max_retries_exhausted","pr":N}`.
