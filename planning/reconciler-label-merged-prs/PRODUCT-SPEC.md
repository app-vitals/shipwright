# PR label reconciler: cover PRs merged before the next sweep

The PR label reconciler (`agent/src/coding/pr-cron-labels.ts`) lists only open PRs. A task-linked PR that is opened and merged before the next sweep never receives the `shipwright` label (or `cron:<id>` for system-cron tasks), because it is no longer in the open list when the sweep runs.

## Requirements
- Each sweep also considers PRs merged in the last 24 hours and applies the same labels as for open PRs.
- Labeling rules are unchanged: task-linked PRs only; `cron:<id>` only for registered system crons.
- A failure listing merged PRs must not break the open-PR sweep.
- Skills and commands still do not hand-label dev-task PRs; the existing guard test stays.

## Success criteria
- A merged, task-linked, unlabeled PR inside the window gets labeled on the next sweep.
- Already-labeled and task-less merged PRs are left alone.
- The label-coverage spec no longer calls the open-to-merge gap acceptable.
