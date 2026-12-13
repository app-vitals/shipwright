# Plan: metrics-canary-summary-route

## Pass 1

Preview Test on #6306 fails because the preview workflow runs the canary from the base-SHA (`trusted/`) checkout, and main's canary still probes `/metrics/queue?preset=7d`, which #6306 removes. Fix: land the canary switch to `/metrics/summary?preset=7d` on main first.

### Design
- `preview/canary/metrics.canary.test.ts`: both `/metrics/queue?preset=7d` fetches become `/metrics/summary?preset=7d` (same `data.tasksBlocked` count).
- `preview/canary/client.ts`: `parseQueueTasksBlocked` error text says "summary" instead of "queue".
- Safe standalone: `/metrics/queue` still exists on main; the change only moves the canary to a live sibling route.

### Tasks
| Task | Depends on | HITL |
|------|-----------|------|
| metrics-canary-summary-route-1.1 | — | |

### Decision Log
- No spec document: planned from a verbal description.
