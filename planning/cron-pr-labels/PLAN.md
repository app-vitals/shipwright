# Plan: cron-pr-labels

## Pass 1 — 2026-11-30 — specs 1

### Design
Add `agent/src/coding/pr-cron-labels.ts`, a periodic pass modelled on `pr-census.ts`: per scoped repo, list open PRs with labels via `ghJson`, list tasks with a PR from the task store, join on `(repo, pr)`, and apply `cron:<originRef>` (50-char truncated) with `gh label create --force` + `gh pr edit --add-label` to PRs whose task has `originKind == "cron"`. Selection is a pure function; failures warn and continue. Register in `periodicPasses` in `extension.ts`; add one line to `docs/agent-ops.md`. No prompt changes.

### Tasks
| Task | Depends on | Layer |
|------|-----------|-------|
| cron-pr-labels-1.1 feat: add cron PR label reconciler | — | Background |
| cron-pr-labels-1.2 feat: wire cron PR label pass into agent | 1.1 | Background |

Both safe to deploy standalone: yes (additive only).

### Decision Log
- Branch-name matching for unlinked direct cron PRs: out of scope.
- Production task listing: `CensusTaskRecord` lacks origin fields; the new module defines its own record type and filters client-side from `GET /tasks?repo=`.
