# Worktree and prior-session recovery (Step 4)

Mechanics for `commands/dev-task.md`. Paths: `${SHIPWRIGHT_REPO_DIR:-$HOME/src}/{repo-slug}`,
`${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-{branch-slug}` (branch slug: `/` → `-`).
Derive `GH_REPO` from `git remote get-url origin` (CWD is the workspace, not the repo).

## Reality check (always, regardless of task-store status)
A crashed session can leave a complete unpushed branch or a green open PR while the task still reads
`in_progress` or `pending`. `git pull`, then check: local branch (`branch --list`), remote branch
(`ls-remote --heads origin`), open PR (`gh pr list --head {branch} --state open`). None exist → fresh start.

If any exist, compare `git diff main...{branch}` to the acceptance criteria; if a PR exists also require
green CI (Actions API on the head SHA).
- **Complete and correct:** do not close or delete. Local-only → rebase and continue. PR exists → PATCH
  `{"status":"pr_open","pr":N}`, reuse/create the worktree, skip Step 5, resume at Step 6 (or Step 10 if CI green).
- **Incomplete, stale, or off-brief:** close the PR with a cleanup comment, delete the remote branch, remove
  any worktree for the branch (`worktree remove --force`, before `branch -D`, since git refuses to delete a
  checked-out branch), delete the local branch, then fresh start.

## Creating the worktree
- Branch absent on remote: `git -C {repo} worktree add {path} origin/main -b {branch}`.
- Present on remote with a merged PR (stale bundle branch): `git push origin --delete {branch}`, then fresh start.
- Present with an open PR or none (bundled task): `fetch origin`, then `worktree add {path} origin/{branch} --track -b {branch}`.
- Worktree already on disk: `worktree remove --force` first, then add.

## Loading the plan
After the worktree exists, load the plan file named by `task.source` (e.g. `planning/{session}/PLAN.md`).
The plan usually lives only on the unmerged `docs/plan-{session}` branch of the session's home repo, so
look in this order:
1. **Worktree:** read `{worktree}/{source}`.
2. **Docs branch:** if missing, resolve the home repo from `GET /sessions/{session}` (`homeRepo`), then in
   that repo's clone (`repos/{home-repo-slug}`) run `git fetch origin docs/plan-{session}` and
   `git show origin/docs/plan-{session}:{source}`.
   **Cross-repo tasks:** when `task.repo` is not the home repo, the task's own repo has no docs branch;
   read the plan from the home repo's clone, never from the task repo.
3. **Neither:** PATCH `{"status":"blocked","blockedReason":"plan_source_not_found: {source} is on neither main nor origin/docs/plan-{session}"}`, release the claim, and stop. Do not improvise another route.

Never read the plan through `GET /documents/{id}` (including `planDocumentId`): the task-store credential
route policy rejects it with 403. Only `GET /documents` and `PATCH /documents/*` are allowed.
