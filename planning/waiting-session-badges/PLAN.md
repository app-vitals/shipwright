# Plan: waiting-session-badges

Requested by Dan. On the admin sessions list, "Waiting on you" sessions should show
whether they are waiting on a human (HITL) or are blocked. A single badge; if a
session is both, Blocked is shown.

## Pass 1

### Design
- The task-store rollup already returns `waitingTasks[].kind` (`hitl` | `blocked` | `pr_blocked`)
  per session. No task-store or API change.
- `admin/src/coding/admin-ui-sessions-list.ts` ignores `waitingTasks` today. Add a pure helper
  `sessionWaitingBadge(session)`: Blocked (`badge-red`) if any waiting task is `blocked` or
  `pr_blocked`; else HITL (`badge-purple`) if any is `hitl`; else none.
- Render it in a new "Status" column in the Waiting on you section only (Active/Closed unchanged).
  Reuse the badge classes/labels from the session detail page (`admin-ui-work-item-pages.ts`).
- Help tip entry for the column in `help-catalogue.ts`.

### Tasks
| Task | Title | Deps |
|------|-------|------|
| waiting-session-badges-1.1 | feat: add hitl/blocked status badge to waiting sessions list | none |

Dependency map: [START] -> waiting-session-badges-1.1

Safe to deploy standalone: yes (additive UI column).

### Decision Log
- `pr_blocked`-only sessions: Dan chose to count as Blocked.
- Precedence: Blocked > HITL (Dan).
