# Plan: docs-pr-worktree-cwd

## Pass 1 — 2026-12-16 — no spec (verbal request)

Request: `open-docs-pr.ts` prints "Docs PR skipped — not a git checkout." when the process cwd is not a git repo, even when `--worktree` names a valid docs worktree.

### Design

**Cause (confirmed).** `stageAndOpen` (`plugins/shipwright/scripts/open-docs-pr.ts`) runs `git rev-parse --show-toplevel` in the process cwd (line 264) before it reads `--worktree`, then derives the repo root, fetch and worktree list from that. An agent invoking plan-session from a non-repo workspace directory therefore never reaches the `--worktree` handling and skips the docs PR, which plan-session treats as non-fatal, so it fails silently into a manual PR.

**Fix.** When `--worktree` is given, run the repo-discovery git calls against it (`git -C <worktree> rev-parse --show-toplevel`, and the fetch and `worktree list` that follow) instead of the cwd. With no `--worktree` the behavior is unchanged (cwd). The worktree validation that follows (on the expected branch, a worktree of this repo) is unchanged. `prList`'s `gh pr list --head` (~lines 289-301) must also run with `{ cwd: repoRoot }`, where `repoRoot` comes from `--worktree`. It currently passes no `cwd`, so with a non-repo cwd gh fails, `prList` returns null, an open docs PR is not reused (`gh pr create` then errors) and merged branch names are reused.

**Tests.** Unit: with `--worktree` set and a cwd that is not a git repo, the script opens the PR (injected `exec` asserts `-C <worktree>` on the discovery calls). Unit: a PR already exists on the branch while cwd is not a git repo, so the existing PR is reused and `gh pr list` receives `cwd` = the worktree/`repoRoot` (asserted on the injected `exec`). Existing cwd-based tests stay.

### Tasks

| Task | Repo | Depends on |
|---|---|---|
| docs-pr-worktree-cwd-1.1 | app-vitals/shipwright | — |

Safe to deploy standalone: yes. Not carried: none. HITL scan: no tasks require human steps.
