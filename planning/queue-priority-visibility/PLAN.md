# Plan: queue-priority-visibility

Session `queue-priority-visibility`, home repo `app-vitals/shipwright`. No spec document: the input was a chat request to make the agent work queue factor in task priority, not only age, and to show priority in the admin.

## Pass 1 — 2026-12-28 — specs none (verbal)

### Findings

- The loop already orders work by effective priority, then age (`agent/src/coding/work-selector.ts`, shipped by the `task-priority` session). Dispatch needs no change.
- `RankedWorkItemSchema` (`admin/src/coding/openapi-schemas-coding.ts`) has no priority field, so the value the agent sends is stripped when the work-queue snapshot is stored.
- Neither Queue & Activity table (`admin/src/coding/admin-ui-queue-pages.ts`) has a priority column.
- `buildMergedWorkQueueRows` (the all-agents view) re-sorts by age only, so it can show a different order from the one agents pick in.

### Design

**Agent.** `rankWorkItems` adds `effectivePriority` (priority after low-priority aging) to each ranked item, next to the declared `priority` it already sends.

**API.** `RankedWorkItemSchema` gains optional `priority` and `effectivePriority` (`low | medium | high`). Regenerate the coding OpenAPI spec and admin types. No DB change: snapshot items are stored as JSON.

**UI.** Both Upcoming tables get a Priority column showing the declared priority with the existing `renderPriorityBadge`. The all-agents view sorts by `effectivePriority` (falling back to `priority`, then `medium`), then age. Add the column's help tip and glossary entry.

The aging rule stays in the agent, which reports its result, so the admin does not keep another copy of the threshold. This follows the existing split (the agent ranks, the admin renders), so no separate research was done.

### Tasks

| Task | Title | Depends on | Complexity / model | HITL |
|---|---|---|---|---|
| queue-priority-visibility-1.1 | fix: show task priority in the work queue and order all agents by it | — | 3 / sonnet | |

```
[START]
  └─ queue-priority-visibility-1.1 (no deps)
```

### Breaking change safety

Safe to deploy standalone: yes. Both fields are optional and additive. An agent that does not send them yet shows as `medium`; an admin that does not accept them yet drops them, as it does today. Either side can roll out first.

HITL scan: no tasks require human steps.
