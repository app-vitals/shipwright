# PR label coverage

Every PR Shipwright opens carries the `shipwright` label; system-cron PRs also carry `cron:<system-cron-id>`. Automation PRs (chart/agent bumps, Renovate) do not.

## Rules
- System-cron PRs: `shipwright` + `cron:<system_cron_id>` (e.g. `cron:test-readiness`).
- `/prd` and `/plan-session` PRs: `shipwright` only, applied by the skill/command (via `open-docs-pr.ts`).
- dev-task PRs: labeled by the reconciler from the task record, not by the skill.
- No other skill or command hand-adds the label, unless the PR cannot be tied to a task (task-less cron docs PRs, hitl suppression PRs).
- Bot/automation PRs stay unlabeled; honesty over coverage.

## Decisions
- Reconciler (`agent/src/coding/pr-cron-labels.ts`) already labels task-linked PRs; unchanged. PullRequest records carry no cron ref and derive `origin=shipwright` from the label or a task row, so they cannot drive labels.
- Task-less cron docs PRs keep the label step in the skill, with the literal system-cron id written in (never a placeholder, to avoid the agent substituting a database id): entropy-scan -> `cron:entropy-patrol`, duplication-scan -> `cron:duplication-patrol`, research-docs -> `cron:docs-freshness`, test-readiness -> `cron:test-readiness`.
- hitl suppression PRs keep the manual `shipwright` label in `hitl.md`.
- The deferred recorded-fixture refresh section in `repo-config/SKILL.md` is deleted; any future version should be a system cron.
- The open-to-merge timing gap is not accepted: a PR that merges before the next sweep would stay unlabeled. The reconciler also sweeps PRs merged in the last 24 hours, so a task-linked PR is labeled even if it merges between sweeps. Stale-label removal still applies to open PRs only. Paging beyond 100 open PRs is out of scope.

## Success criteria
- dev-task text no longer instructs manual labeling.
- Each task-less cron docs PR skill labels `shipwright` plus its literal `cron:<id>`.
- A guard test fails if another skill/command starts hand-adding the label.
