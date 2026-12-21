# Consumer bump branch rule

## Problem
A consumer task for an upstream release (`github-app-actions-write-2.1`) used an invented branch instead of the bump branch the downstream-consumers lookup returns. Its PR changed the read-only `docs/platform` snapshot, failed the docs guard, and duplicated a bump the release conductor had already merged.

## Requirements
1. plan-session: any task with a `{ID}@released` edge on another repo takes its `branch` from the downstream-consumers lookup. It never invents one.
2. dev-task: before building, check whether the acceptance criteria are already met on `origin/main`; if so, close the task as already done with no PR. Generic, no repo or branch names.
3. Repo-specific rules live in the repo's CLAUDE.md, not the skills: the conductor owns `@app-vitals/agent-*` bumps; only `chore/platform-release` may change `docs/platform`; a pure-bump consumer task is not created.

## Success criteria
A plan for an upstream change yields consumer tasks on the lookup's branch, and a bump that already landed does not produce a PR.
