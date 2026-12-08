# Plan: task-priority

Session `task-priority`, home repo `app-vitals/shipwright`. No spec document: the input was a design conversation (Dan, 2026-12-07).

## Pass 1 — 2026-12-07 — specs none (verbal)

### Design

**Decisions (Dan):**
- Priority lives on the **task**, not the session. Sessions only supply a default that plan-session stamps onto their tasks.
- Enum `low | medium | high`, default `medium`. Patrol/system-cron-filed tasks write `low`. `high` only when asked for explicitly in a plan session.
- PRs inherit priority from the linked task (join on `(repo, pr)`); a PR with no task counts as `medium`.
- The loop sorts by effective priority, then age (`agent/src/coding/work-selector.ts`: `selectNextWorkItem`, `rankWorkItems`).
- Aging: a `low` item older than 7 days is treated as `medium` (env `SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS`, default 7). `high` never ages.
- `test-fix` currently writes a coverage-criticality tier (`critical|high|medium`) into `priority`. That is not urgency: it now writes `low`, and the tier moves into the description. Migration maps open `test-*` tasks to `medium`.

**Business logic:** a shared priority module (constants, `normalizePriority`, `effectiveRank(priority, createdAt, now)`).
**DB:** the column stays `priority String?` (no DB enum). A data migration normalizes existing values: `urgent`/`high`→`high`; `low`→`low`; everything else, null included, →`medium`; open `test-*` tasks →`medium`. Live data at planning time: 4,997 tasks, only 1 open task has a priority set; the rest are terminal and never ranked.
**API:** create/bulk default to `medium`; strict enum validation (400) lands last, after all writers are updated.
**Ranking:** task-store `?ready=true` returns priority for tasks and PRs (PRs via task join); the loop applies priority + aging in the selector.
**UI:** admin shows a priority badge and an editable select.

### Breaking-change safety
Strict validation is a tightening of an accepted-anything field. Writers that emit non-enum values (`test-fix` today) are updated first; strict validation (3.1) depends on all writer tasks, so no deployed writer starts getting 400s. No DB constraint is added.

### Tasks
| Task | Title | Depends on | Complexity / model |
|---|---|---|---|
| task-priority-1.1 | feat: priority enum module, default and backfill migration | — | 4 / sonnet |
| task-priority-1.2 | feat: test-fix writes low priority | — | 2 / haiku |
| task-priority-1.3 | feat: patrol fix skills write low priority | — | 3 / sonnet |
| task-priority-1.4 | feat: plan-session priority defaults and high on request | 1.1 | 3 / sonnet |
| task-priority-2.1 | feat: ready endpoint returns task and PR priority | 1.1 | 4 / sonnet |
| task-priority-2.2 | feat: loop ranks by priority then age with low aging | 2.1 | 4 / sonnet |
| task-priority-3.1 | feat: strict priority enum validation | 1.1, 1.2, 1.3, 1.4 | 3 / sonnet |
| task-priority-3.2 | feat: admin priority badge and editor | 1.1 | 3 / sonnet |
| task-priority-4.1 | docs: task priority semantics and aging | 2.2, 3.1 | 2 / haiku |

```
[START]
  ├─ 1.1 ─┬─ 1.4 ─┐
  │       ├─ 2.1 ─ 2.2 ─┐
  │       └─ 3.2        │
  ├─ 1.2 ───────────────┼─ 3.1 ─ 4.1
  └─ 1.3 ───────────────┘
```

Not carried: no deploy/pin gates (dependency edges only, per Dan).
