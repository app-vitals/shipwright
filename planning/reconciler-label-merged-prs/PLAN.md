# Plan: reconciler-label-merged-prs

## Pass 1 — 2026-12-15 — specs 1

### Design
`processRepo` in `agent/src/coding/pr-cron-labels.ts` lists only `--state open` PRs, so a task-linked PR opened and merged between sweeps is never labeled. Add a second `gh pr list --state merged --search "merged:>=<now-24h>"` (same `number,labels` JSON, `--limit 100`) and run the results through the existing `selectPrsToLabel`, label upsert and `addLabel` path. Label removal (`selectLabelsToRemove`) stays open-PR only. A failure in the merged listing is caught and logged; the open-PR sweep is unaffected. The 24h window is a one-time catch-up; already-labeled PRs are skipped.

Safe to deploy standalone: yes (additive; no renames, removals or constraints).

### Tasks
| Task | Title | Depends on | HITL |
|------|-------|-----------|------|
| reconciler-label-merged-prs-1.1 | feat: label recently merged PRs in the PR label reconciler | — | |
| reconciler-label-merged-prs-2.1 | docs: document merged-PR label coverage | 1.1 | |

### Dependency Map
[START]
  └─ reconciler-label-merged-prs-1.1
        └─ reconciler-label-merged-prs-2.1

### Decision Log
- Lookback window: 24h (confirmed by Dan).
- Removal of stale `cron:*` labels is not extended to merged PRs.
