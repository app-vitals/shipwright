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

## Pass 2 — 2026-11-30 — specs 2

### Design
Fix the one confirmed mismatch (`security-scan`/`security-fix` default `--cron` is `security-patrol-maintenance`; the registered id is `security-patrol`) and add a root-level content test that reads `DEFAULT_SYSTEM_CRONS` and scans skills and commands for `--cron` defaults and hard-coded `originRef` literals, so existing and future crons stay aligned. No metrics, reconciler or session code changes; no backfill. Legacy `*-patrol-maintenance` names in `docs/migration.md` and the admin integration test refer to removed per-agent cron rows and are left alone.

### Tasks
| Task | Depends on | Layer |
|------|-----------|-------|
| cron-pr-labels-2.1 fix: align security skills' default cron id | — | Background |
| cron-pr-labels-2.2 test: guard skill cron ids against registered system crons | 2.1 | Background |

Both safe to deploy standalone: yes.

### Decision Log
- Fix direction: skills move to `security-patrol`, not a new registered id.
- Guard allowlist: `test-fix` (skill-origin) and `<CRON_ID>` / `<origin-cron id>` placeholders (ids starting with `<` skipped); scan covers all default, `--cron <id>`, and JSON/prose `originRef` forms.
