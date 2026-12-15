# worktree-cleanup

## Problem

An agent's 40 GiB home volume filled up and the agent crash-looped on ENOSPC. Worktrees were the largest item, followed by tool caches. Review and dev-task leave worktrees behind, and the existing merged-PR removal runs once and skips anything modified within cleanup_after_days (14), so removal falls to the 14-day sweep.

## Findings

- Every phase removes a leftover worktree before creating one, so keeping worktrees saves no install time. Recent bun installs with a warm cache: median about 6s, max about 11s (116 runs).
- Dependency files are mostly hardlinked to the bun cache, so cache pruning alone frees little while worktrees exist.
- Of 25 recent worktrees sampled, 22 were clean and on a remote.

## Design

- Loop orchestrator removes the worktree after review and patch finish, and after dev-task once the task leaves in_progress, only when nothing is uncommitted or unpushed.
- A periodic pass removes merged or closed PRs' worktrees after 24 hours unchanged. It replaces the reconciler's one-time removal.
- Patch's success cleanup step is dropped; remove-leftover-first stays.
- One 10 GiB budget across tool caches, largest cleared first, only while no session runs.
- The 14-day sweep is unchanged.

## Decision Log

- Patch cleanup step: dropped, accepting that runs outside the loop leave worktrees (no periodic pass for local plugin users).
- Periodic pass grace: 24 hours unchanged (top-level directory mtime, approximate).
- Cache limit: one total budget rather than per cache, so many caches cannot together fill the disk.
- Maven and Gradle caches are out of scope: they are not pinned to the persistent volume.

## Tasks

| Task | Repo | Title | Depends on | Branch | Model | Hours |
|---|---|---|---|---|---|---|
| worktree-cleanup-1.1 | app-vitals/shipwright | feat: remove worktrees in code after loop dispatches finish | - | feat/worktree-cleanup-loop-removal | sonnet | 5 |
| worktree-cleanup-1.2 | app-vitals/shipwright | refactor: drop patch's success cleanup step | worktree-cleanup-1.1 | feat/worktree-cleanup-loop-removal | sonnet | 1 |
| worktree-cleanup-1.3 | app-vitals/shipwright | feat: remove finished-PR worktrees in a periodic pass | worktree-cleanup-1.1 | feat/worktree-cleanup-1-3-remove-finished-pr | sonnet | 6 |
| worktree-cleanup-2.1 | app-vitals/agent | feat: cap tool cache size at 10G | - | feat/worktree-cleanup-2-1-cap-tool-cache | sonnet | 6 |

### worktree-cleanup-1.1: feat: remove worktrees in code after loop dispatches finish

Add a shared safe-removal helper for worktrees and call it from the loop orchestrator when a dev-task, review or patch dispatch is finished. Review and patch: after the resume loop ends. Dev-task: only once the task has left in_progress, so a later resumed session still finds its worktree. Safe means no uncommitted or untracked changes and HEAD reachable from a remote ref. Honor the cleanupMergedWorktrees policy and SHIPWRIGHT_WORKTREE_DIR. Safe to deploy standalone: yes.

- A finished review or patch dispatch removes its worktree after all resume attempts, never between them
- A dev-task dispatch removes its worktree only when the task is no longer in_progress
- A worktree with uncommitted or untracked changes, or unpushed commits, is kept and the reason is logged; a removal failure never fails the dispatch
- Nothing is removed when cleanupMergedWorktrees is false, or while the item's claim is still held
- Tests: unit tests for orchestrator timing and skip reasons with injected doubles; integration test for the helper against a real temporary git repo (clean, dirty, unpushed). No existing tests retired

### worktree-cleanup-1.2: refactor: drop patch's success cleanup step

Remove the post-push worktree removal from the patch command and its lane references. Keep the 'remove a leftover worktree first' setup step. Accepted tradeoff: patch runs outside the loop no longer remove their own worktree. Ships in the same PR as the loop cleanup.

- patch.md and the patch lane references no longer remove the worktree after a successful push
- Setup still removes a leftover worktree before adding one
- Tests: update patch.content.test.ts to drop the cleanup step from the expected skeleton order and assert the leftover removal remains

### worktree-cleanup-1.3: feat: remove finished-PR worktrees in a periodic pass

Add a coding-extension periodic pass that removes worktrees whose PR is merged or closed once the directory has been unchanged for 24 hours, using the safe-removal helper. Cover detached checkouts (match by directory name) as well as branch checkouts. A clean worktree whose HEAD is an ancestor of the finished PR's head commit counts as pushed even if the remote branch was deleted. Replace the one-time merged-PR removal in pr-state-reconciler (and its cleanup_after_days gate) in the same PR. Batch GitHub lookups to respect rate limits. The 14-day sweep is unchanged. Safe to deploy standalone: yes (the removed code is internal; grep for callers first).

- Worktrees for merged or closed PRs, branch or detached, are removed after 24 hours unchanged; open-PR and no-PR worktrees are kept
- Clean worktrees of squash-merged PRs with deleted branches are removed; dirty ones or ones with commits outside the PR are kept and logged
- The pass retries on every tick, honors cleanupMergedWorktrees, and one failing directory does not stop the rest
- The reconciler's one-time removal is gone and docs that describe it are updated
- Tests: unit tests for selection with injected clock and GitHub fixtures; integration test for the squash-merged case in a temporary git repo; retire the reconciler's worktree removal and staleness tests because this pass replaces that path

### worktree-cleanup-2.1: feat: cap tool cache size at 10G

Add a runtime periodic pass that keeps tool caches within one total budget, default 10 GiB, set by SHIPWRIGHT_AGENT_PACKAGE_CACHE_MAX_GB. Covered: each directory under <agent home>/cache and the Go module cache; locate the Cargo registry and cover it if it is on the persistent volume. mise-installed toolchains are not cache and are never touched. When over budget, clear the largest caches first until under. Run only while no agent session is running; the runtime has no such signal today as far as planning found, so add one covering cron, loop, Slack and chat runs. Size measurement can be slow on network disks, so it must not block the event loop. Additive exports only (runtime/ is a contract path).

- Over budget, caches are cleared largest first until the total is within budget; under budget, nothing is touched
- No cache is cleared while any agent session is running, and a session starting during a clear cannot read a half-deleted cache
- Read-only Go module files are removed successfully; mise toolchains are untouched; one failure does not stop the pass
- The env var is documented and bun run check:config-docs passes
- Tests: unit tests for selection and idle gating; integration test clearing a temporary cache tree including read-only files. No existing tests retired

## Dependency Map

```
[START]
  |- worktree-cleanup-1.1
  |    |- worktree-cleanup-1.2 (same PR)
  |    |- worktree-cleanup-1.3
  |- worktree-cleanup-2.1
```

## Breaking Change Safety

1.3 removes internal reconciler code and replaces it in the same PR. 2.1 adds only. No HITL tasks.

## Pass 2 — 2026-12-15 — specs none (verbal)

### Goal

The reaper still logs `is not a working tree` every pass for one folder that is a leftover standalone clone: it has a real `.git` directory, but git does not list it as a worktree. Task 3.1 handled folders with no `.git` at all and does not cover this shape.

### Design

In `runtime/worktree-reaper.ts` (app-vitals/agent), when `git worktree remove` fails for a stale folder with `is not a working tree` and the folder's `.git` is a directory, delete it with the existing confined delete (plain directory directly under `worktrees/`, symlinks refused). Log the folder name. Fresh folders, a `.git` file, and every other failure behave as before.

Test reasoning: unit only, with the injected deps. Cases: stale standalone clone removed, fresh one left, symlink refused, other errors not treated as removable.

### Tasks

#### worktree-cleanup-4.1: fix: remove stale standalone clones in the worktree reaper
- Repo app-vitals/agent, layer Background, 2h, complexity 3, sonnet (bumped one tier because it deletes files), priority medium
- No dependencies (3.1 is deployed)
- Acceptance: stale folder whose `git worktree remove` fails with `is not a working tree` and whose `.git` is a directory is deleted with the confined delete and logged by name; fresh folders, a `.git` file and other failures are unchanged; unit tests added for removed, fresh, symlink and other-error cases, nothing retired

### Dependency Map

```
[START]
  |- worktree-cleanup-4.1 (no deps)
```

### Breaking Change Safety

Internal reaper behaviour only; no exported or API change. Safe to deploy standalone: yes. No HITL tasks.

### Decision Log

- Stale standalone clone: delete it (owner decision) — it is past the 14-day cutoff and forced worktree removal already discards unpushed work.
