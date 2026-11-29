# Plan: system-cron-sessions

## Pass 1 — 2026-11-29 — specs 1

### Design

**Approach.** Give cron-created tasks a session at the one place every task is written. A pure helper `deriveCronSession` returns `{originRef}-{repo-slug}` (lowercased, validated against `^[a-z][a-z0-9-]{0,63}$`) when a task has `originKind: "cron"`, a non-empty `originRef`, a `repo` and no session; an invalid result returns null and logs a warning, never failing the write. `TaskService.create()` and `bulk()` call it before the existing `SessionService.upsert()`; an explicit session always wins. `TaskService.update()` (PATCH) gains a Session-row upsert when a non-blank `session` is set, in the same transaction, so a patched task becomes visible in the sessions list (which starts from Session rows). The backfill of open tasks is an agent-run step through `PATCH /tasks/{id}`, not code. The task-store skill's cron-origin convention documents the rule.

**Retention.** `SessionRetentionReaper` archives only sessions with no open tasks after an inactivity window and `upsert()` un-archives on a new write, so cron sessions need no reaper change.

**Testing.** Unit for the helper; integration for `create()`, `bulk()` and `update()` against a real database; content test for the skill.

**Breaking change safety.** Additive: tasks with an explicit session or a non-cron origin are untouched. All tasks safe to deploy standalone.

### Tasks

| Task | Title | Deps | HITL | Complexity | Model |
|------|-------|------|------|-----------|-------|
| system-cron-sessions-1.1 | fix: derive a session for cron-origin tasks and create the Session row on PATCH | — |  | 3 | sonnet |
| system-cron-sessions-2.1 | chore: backfill open cron tasks into sessions | 1.1 | ⚠ HITL | 1 | haiku |
| system-cron-sessions-3.1 | docs: document cron sessions in the task-store skill | 1.1 |  | 1 | haiku |

### Dependency Map

```
[START]
  └─ system-cron-sessions-1.1: derive session + PATCH session upsert (no deps)
        ├─ system-cron-sessions-2.1: backfill open cron tasks (needs 1.1) ⚠ HITL
        └─ system-cron-sessions-3.1: document cron sessions in the skill (needs 1.1)
```

### Decision Log

None (interactive pass; decisions are in the spec's Resolved Decisions).
