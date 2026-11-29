# Plan: sessions-sort

Home repo: app-vitals/shipwright. Request: sort sessions by creation date on the admin Sessions page.

## Pass 1

### Design
Add a `createdAt` sort (newest first) to the sessions list.
- **Task-store** (`task-store/src/session-service.ts`, `task-store/src/openapi-schemas.ts`): extend the `sort` enum with `createdAt`. Sort all items by `Session.createdAt` descending. `Session.createdAt` is a non-null column defaulting to `now()` and no backfill exists, so no first-task fallback is needed.
- **Admin** (`admin/src/coding/admin-ui-sessions-list.ts`): widen the `SessionsListFilters.sort` union and the query parsing, add a "Created (newest first)" `<option>` to the Sort select, and keep `sort` in the pagination params.
- **No sort-order toggle.** No other admin list exposes one; matches the existing pattern.

### Decision Log
- Fallback to first-task createdAt: skipped (confirmed by Dan) — Session.createdAt is always set.
- Sort order toggle: not added (Dan) — no other admin page has one.

### Tasks (bundled on `feat/sessions-sort-created-sort`)
| Task | Depends on | HITL |
|------|-----------|------|
| sessions-sort-1.1 feat: add createdAt sort to sessions list API | — | |
| sessions-sort-1.2 feat: add Created option to admin sessions Sort select | 1.1 | |

```
[START]
  └─ sessions-sort-1.1
        └─ sessions-sort-1.2
```

Breaking Change Safety: both additive, defaults unchanged. Safe to deploy standalone: yes.
