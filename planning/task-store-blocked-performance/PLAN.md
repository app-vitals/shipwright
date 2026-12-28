# Plan: task-store-blocked-performance

## Pass 1

### Problem

Listing blocked tasks stalls the task store's single thread for many seconds, so
unrelated requests time out and look like database failures. On a store with about
6,400 tasks (about 110 open), stalls of 11-15s were observed.

- `TaskService.listBlocked()` loads every task, open or closed.
- It calls `computeBlockedBy()` once per task, and each call that has dependencies
  rebuilds an id lookup over the whole list. Work grows with the square of the task count.
- `listReady()` also loads every task.

`GET /blocked-summary` and `GET /tasks?state=blocked` use `listBlocked()`.

### Design

1. Load only what the answer needs: tasks whose status is not in `CLOSED_STATUSES`
   (this includes `blocked`), then the tasks their `dependencies` reference, by id.
   The board-column query in `task-service.ts` already loads dependencies this way.
2. Build the id lookup once per account and reuse it in every `computeBlockedBy()` loop.

No response, filter or ordering changes. Delta loading and caching were rejected:
older tasks change too (unblocks, merged dependencies), so every change would have
to be tracked.

Not in this plan: new latency metrics. The existing event-loop lag and request
duration metrics were enough to find this.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| task-store-blocked-performance-1.1 | - | |

```
[START]
  └─ 1.1 blocked and ready lists load open tasks plus dependencies, one lookup
```

### Breaking Change Safety

Safe to deploy standalone: yes. Internal change; results are identical.
