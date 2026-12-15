# Plan: shipwright-pr-label-coverage

## Pass 1 — 2026-12-04 — specs 1

### Design
- Reconciler (`agent/src/coding/pr-cron-labels.ts`) already gives `shipwright` to every task-linked open PR and `cron:<id>` to system-cron tasks; unchanged.
- Remove manual labeling from dev-task (`commands/dev-task.md`, `references/dev-task/push-and-ci.md`); the reconciler covers it (open PRs and PRs merged in the last 24h, so merging before a sweep does not leave a PR unlabeled).
- Task-less cron docs PRs (entropy-scan, duplication-scan, research-docs, test-readiness) keep a skill-level label step, adding the literal system-cron id label. Literal ids avoid the agent substituting a database id.
- hitl suppression PRs (Steps 6a/6b) keep the manual `shipwright` label. Linking `pr` onto the hitl task would flip Step 6c to its "don't mark done" branch.
- Delete the deferred recorded-fixture refresh section from `skills/repo-config/SKILL.md`.
- Bot/automation PRs (bump-chart, bump-agent, library-chart-release, Renovate) stay unlabeled.
- PullRequest records are not used: no cron ref, and `origin=shipwright` derives from the label or a task row.

### Tasks
| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| shipwright-pr-label-coverage-1.1 | — | 2.1 | |
| shipwright-pr-label-coverage-1.2 | — | 2.1 | |
| shipwright-pr-label-coverage-1.3 | — | — | |
| shipwright-pr-label-coverage-2.1 | 1.1, 1.2 | — | |

```
[START]
  ├─ -1.1 stop dev-task manual label
  ├─ -1.2 cron docs PRs: shipwright + literal cron:<id>
  └─ -1.3 delete fixture-refresh section
        (1.1, 1.2) └─ -2.1 guard test
```

### Breaking Change Safety
All tasks edit skill/command markdown and their content tests only. Safe to deploy standalone: yes.

### Not carried
- Reconciler paging past 100 open PRs: out of scope for now.
- hitl PR linking: deliberately kept manual.
