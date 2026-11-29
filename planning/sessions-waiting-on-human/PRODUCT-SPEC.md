<!-- shipwright: session=sessions-waiting-on-human repos=app-vitals/shipwright spec=0001 -->
# Sessions waiting on a human — Product Specification

**Date**: 2026-11-29
**Session**: sessions-waiting-on-human
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Make sessions first-class in the task-store skill so the owner can ask the agent short questions in Slack ("what's waiting on me?") and unblock work. The sessions API and rollup already compute "waiting on a human"; the skill documents none of it and the waiting entries carry no title. This spec documents it, adds task titles, and defines a concise two-level answer shape (session list, then drill-in).

## Problem Statement

Asked "what sessions are waiting on a human?", the agent queried `GET /tasks?hitl=true` and reported 20 tasks, while the sessions rollup (the source the admin sessions page uses) reports 6 waiting sessions. The task-store skill never documents `GET /sessions`, its filters, the `waitingTasks` shape, or what "waiting" means, so the agent used the wrong lens. `waitingTasks` is also only `{id, kind}`, so telling what a task is needs one extra fetch per task.

## Users & Context

Dan McAulay (and Dave) asking the Doc agent questions in Slack, mostly from a phone. They use the admin sessions page today, filtered by organization and soon by owner user id, and want the same view conversationally. They want a short high-level list first and to drill into a session on request, not a wall of detail.

---

## Features

### Feature 1: Document sessions in the task-store skill

**Priority**: High
**Description**: Add a `GET /sessions` section to the skill so the agent picks the sessions rollup, not `?hitl=true`, for "what's waiting" questions.

**User Stories**:
- As an owner, I want the agent to use the same definition of "waiting" as the admin sessions page so its answers match what I see.

**Requirements**:
- Document filters: `state` (waiting, active, closed, empty, archived, all), `org`, `repo`, `owner` (email), `ownerId`, `q`, `agentId`, `sort` (waitingSince, lastActivityAt, createdAt), `limit`, `cursor`.
- Document response fields: `slug`, `state`, `waitingSince`, `owner`, `ownerId`, `homeRepo`, `repos`, `counts`, `waitingTasks`.
- Define "waiting on a human" as the rollup does: an open task that is `blocked`, or whose PR is blocked (`pr_blocked`), or is `hitl: true` with no unmet dependency. State that `GET /tasks?hitl=true` is a different, broader set and is not the answer to "what is waiting".
- State that `org` matches the org segment of a session's repos.

**Acceptance Criteria**:
- [ ] The skill has a `GET /sessions` section listing every filter and sort value above.
- [ ] The skill defines the three waiting kinds and says not to use `?hitl=true` for waiting questions.
- [ ] `SKILL.content.test.ts` asserts the new section, the filter names and the three kinds are present.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/SKILL.md` — new sessions section
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/SKILL.content.test.ts` — content assertions
- `app-vitals/shipwright`: `task-store/src/session-rollup.ts` — `classifyWaiting` is the source of the definition

**Testing Strategy**: Layer: unit — content test over a static markdown file.

---

### Feature 2: Task title on each waiting entry

**Priority**: High
**Description**: Each `waitingTasks` entry carries the task `title` so one call shows what is waiting without fetching each task.

**User Stories**:
- As an owner, I want to see what each waiting task is without opening it.

**Requirements**:
- `waitingTasks` entries become `{id, kind, title}`. The change is additive, so existing consumers keep working.
- The OpenAPI schema, the generated admin types and any admin type that mirrors the entry include `title`.
- Description is not added. It stays available via `GET /tasks/:id`.

**Acceptance Criteria**:
- [ ] `GET /sessions` returns `title` on every `waitingTasks` entry.
- [ ] A rollup unit test asserts `title` for each of the three kinds.
- [ ] The generated OpenAPI and admin types are regenerated and checked in, and the admin typecheck passes.
- [ ] The admin sessions page renders unchanged.

**Technical Considerations**: The rollup input type may not carry `title` today; verify and extend it. Follow the repo's spec and type generation scripts (`generate:task-store-spec`, `generate:admin-types`).

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/session-rollup.ts` — `WaitingTaskEntry`, `classifyWaiting` callers
- `app-vitals/shipwright`: `task-store/src/session-service.ts` — rollup type at line ~160
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts` — response schema
- `app-vitals/shipwright`: `admin/src/coding/task-store-types.ts` — generated types
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-sessions-list.ts` — local `Session` type

**Testing Strategy**: Layer: unit for the rollup; integration for the `GET /sessions` response.

---

### Feature 3: Concise Slack recipes (list, then drill)

**Priority**: High
**Description**: Recipes in the skill that make the agent answer in two levels: a short session list first, details only when asked.

**User Stories**:
- As an owner on my phone, I want a short list of sessions waiting on me, then to drill into one.

**Requirements**:
- Level 1 ("what's waiting on me?"): `GET /sessions?state=waiting&sort=waitingSince`. Reply with one line per session: slug, count of waiting tasks, waiting since. Mine first, then an "unowned" group.
- "Mine" = sessions whose `owner` equals the requester's email (the sender email in the `[Name <email>]:` prefix). Sessions with no owner are listed separately, never merged into mine. `ownerId` matching is deferred until the admin owner-id filter lands.
- Org question ("waiting in the app-vitals org?"): same call with `org=`.
- Level 2 ("what's blocking <session>?"): list that session's `waitingTasks` as `id — title (kind)`. Fetch a task's description only when asked.
- Entry points: the owner may start at level 1 (the list) or name a session directly ("what's blocking <session>?", "unblock <session>"), which skips the list and starts at level 2. Either way the agent first shows every waiting task in that session (`id — title (kind)`), so the owner sees all of them before deciding on any.
- Level 3 (working a task): when the owner picks a task from that list (or the agent walks them in order after "unblock <session>"), the agent works exactly one task at a time: drills into that task (description on request), proposes its action, waits for the owner, then moves to the next. It never batches or runs several unblocks at once. This is how the owner works interactively; the agent fleet still works queued tasks in parallel.
- Reply follows the existing Slack style (headline first, ask last, short); the recipe states the two-level rule explicitly rather than assuming it.
- Example phrases are listed in the skill.

**Acceptance Criteria**:
- [ ] The skill contains the level 1 and level 2 recipes, the mine-then-unowned rule and the org variant.
- [ ] The skill says a named session starts at level 2 without the list, and that all waiting tasks are shown before any single one is worked.
- [ ] The skill lists at least four example phrases.
- [ ] `SKILL.content.test.ts` asserts the recipes and the mine-then-unowned rule are present.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/SKILL.md` — recipes next to Session owners
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/SKILL.content.test.ts`

**Testing Strategy**: Layer: unit — content test.

---

### Feature 4: Unblock actions by waiting kind

**Priority**: Medium
**Description**: The skill maps each waiting kind to the action that clears it, so "unblock <session>" works.

**User Stories**:
- As an owner, I want to say "unblock <session>" and have the agent walk me through what clears each item.

**Requirements**:
- `hitl`: run `/shipwright:hitl` for the task.
- `blocked`: `POST /tasks/{id}/unblock` (optional `{to}`), after showing the task's `blockedReason`.
- `pr_blocked`: `POST /prs/{id}/unblock`.
- The agent handles one task at a time: it proposes the action for that task and runs it only after the owner confirms, then moves on to the next task. No batch or per-session "go".

**Acceptance Criteria**:
- [ ] The skill has a kind-to-action table with the three rows above.
- [ ] The skill says to work one task at a time and confirm before each unblock, with no batch option.
- [ ] `SKILL.content.test.ts` asserts the table.

**Technical Considerations**: Verify against the live endpoints that `POST /prs/:id/unblock` takes the PR record id, not the PR number, before writing the table.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/SKILL.md` — endpoint table rows for `/tasks/:id/unblock`, `/prs/:id/unblock`

**Testing Strategy**: Layer: unit — content test.

---

## Technical Constraints
- The `title` change is additive; no existing consumer may break.
- Generated spec and type files are regenerated with the repo scripts, never hand-edited.
- No owner email is written to any committed file.

## Scope

**In Scope**:
- Skill documentation and recipes for sessions.
- `title` on `waitingTasks`.

**Out of Scope**:
- How system crons appear in the sessions list (sessions and system crons don't fit well yet; possibly one session per cron type). Follow-up PRD after this one.
- Backfilling owners on unowned sessions.
- `ownerId` matching for "mine".
- Adding task description to `waitingTasks`.
- Admin sessions page changes.

## Priorities & Sequence

Feature 2 (API title) before Feature 3 (recipes use `title`). Features 1 and 4 are independent and can be written alongside either.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1 Document sessions | unit | static markdown content test |
| 2 Task title | unit + integration | pure rollup logic plus the HTTP response shape |
| 3 Slack recipes | unit | static markdown content test |
| 4 Unblock actions | unit | static markdown content test |

## Resolved Decisions

- **Source of "waiting"**: Use the sessions rollup, not `?hitl=true`. — Rationale: it matches the admin sessions page and excludes hitl tasks that still have unmet dependencies.
- **"Mine" and unowned**: Mine first, then unowned as a separate group. — Rationale: owner's choice; many sessions currently have no owner.
- **Answer shape**: Session list first (or start straight from a named session), then all waiting tasks in the session, then one task at a time with drill-in; written into the skill. — Rationale: owner reads on a phone; stating it in the skill keeps behavior consistent across agents.
- **Task title**: Added to `waitingTasks`; description stays behind `GET /tasks/:id`. — Rationale: title is the quickest way to tell what a task does; descriptions may come later _(can be revisited)_.
- **Mine matching**: By owner email now, `ownerId` later. — Rationale: `ownerId` filtering is being built separately.
- **Unblock execution**: One task at a time; propose, then run only on owner confirmation; no batching. — Rationale: owner's stated working style when working interactively (one thing, then move on), while agents run queued work in parallel; unblocking is also a state change.
- **System crons in sessions**: Separate follow-up PRD. — Rationale: owner's call.

## Success Criteria

Asking the agent "what's waiting on me?" returns a short list matching the admin sessions page for that owner, followed by unowned sessions; "what's blocking <session>" lists id, title and kind per waiting task; "unblock <session>" proposes the right action per kind. The skill content test and the task-store and admin test suites pass.
