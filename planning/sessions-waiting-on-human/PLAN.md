# Plan: sessions-waiting-on-human

## Pass 1 — 2026-11-29 — specs 1

### Design

**Approach.** Two surfaces, both small. (1) API: carry the task `title` through the session rollup so each `waitingTasks` entry is `{id, kind, title}`. (2) Skill: document `GET /sessions`, the rollup's definition of "waiting", a list-then-drill Slack recipe, and a kind-to-unblock-action table, all in `task-store/SKILL.md`, asserted by `SKILL.content.test.ts`.

**Business logic.** `SessionRollupTaskLike` (`task-store/src/session-rollup.ts`) gains `title?: string | null`. `WaitingTaskEntry` gains `title`; the push in `computeSessionRollup` passes `task.title ?? ""`. `classifyWaiting` is unchanged. `session-service.ts` already hands full Task rows to the rollup, so no service change is expected beyond types.

**API.** `SessionSchema.waitingTasks` items in `task-store/src/openapi-schemas.ts` gain `title: z.string()`. Regenerate the task-store spec and admin types (`bun run generate:task-store-spec`, `bun run generate:admin-types`); never hand-edit generated files. Additive: existing consumers (admin sessions list type) ignore the extra field.

**Views/UX.** None. The admin sessions page is unchanged.

**DB.** None.

**Skill content.**
- `GET /sessions` section: filters `state`, `org`, `repo`, `owner`, `ownerId`, `q`, `agentId`, `sort`, `limit`, `cursor`; response fields; the three waiting kinds as `classifyWaiting` defines them; `?hitl=true` is a different, broader set.
- Recipes: level 1 list (`state=waiting&sort=waitingSince`, mine first by owner email, unowned separate, one line per session); a named session starts at level 2 (all waiting tasks as `id — title (kind)`); level 3 works one task at a time with drill-in (description via `GET /tasks/:id`).
- Unblock table: `hitl` → `/shipwright:hitl`; `blocked` → `POST /tasks/{id}/unblock`; `pr_blocked` → `POST /prs/{id}/unblock`. One task at a time, confirm before each.

**Testing.** Unit for the rollup and OpenAPI schema; integration for the `GET /sessions` response (existing `session-service.integration.test.ts`); unit content test for the skill.

**Breaking change safety.** Only an additive field. No renames or removals. All tasks safe to deploy standalone.

### Tasks

| Task | Title | Repo | Deps | HITL | Complexity | Model |
|------|-------|------|------|------|-----------|-------|
| sessions-waiting-on-human-1.1 | feat: add task title to session waitingTasks | app-vitals/shipwright | — |  | 3 | sonnet |
| sessions-waiting-on-human-2.1 | docs: document GET /sessions and waiting semantics in the task-store skill | app-vitals/shipwright | 1.1 |  | 2 | haiku |
| sessions-waiting-on-human-2.2 | docs: add list-then-drill Slack recipes and unblock actions to the task-store skill | app-vitals/shipwright | 2.1 |  | 2 | haiku |

### Dependency Map

```
[START]
  └─ sessions-waiting-on-human-1.1: feat: add task title to session waitingTasks (no deps)
        └─ sessions-waiting-on-human-2.1: docs: GET /sessions + waiting semantics (needs 1.1)
              └─ sessions-waiting-on-human-2.2: docs: Slack recipes + unblock actions (needs 2.1)
```

Not carried: the spec's "skill content test and task-store and admin suites pass" is enforced by the repo merge gate.

### Decision Log

None (interactive pass; decisions are in the spec's Resolved Decisions).
