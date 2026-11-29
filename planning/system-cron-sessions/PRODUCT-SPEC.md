<!-- shipwright: session=system-cron-sessions repos=app-vitals/shipwright spec=0001 -->
# System cron work in the sessions list — Product Specification

**Date**: 2026-11-29
**Session**: system-cron-sessions
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Tasks created by system crons (error patrol, entropy, security, docs freshness, test readiness, agent readiness and others) have no session, so work that is blocked or waiting on a human never appears on the admin sessions page or in the sessions rollup. This spec gives that work a session automatically: one session per cron type per repo, set by the task store when the task is created.

## Problem Statement

On 2026-11-29, 32 open tasks had no session; 30 of them were blocked or `hitl`, almost all error-patrol work. Of 4,105 tasks, 230 carry `originKind: "cron"` and all but one have no session. The sessions page and `GET /sessions` only see tasks through their session slug, so none of this work shows up in "waiting on you", however long it has waited.

## Users & Context

Dan and Dave, who use the admin sessions page (filtered by organization, soon by owner) and ask the agent "what's waiting on me?" (see the `sessions-waiting-on-human` session). Cron-created work should appear there like any other session.

---

## Features

### Feature 1: The task store derives a session for cron tasks

**Priority**: High
**Description**: When a task is created with `originKind: "cron"`, a non-empty `originRef`, a `repo`, and no session, the task store sets `session` to `{originRef}-{repo-slug}`, for example `error-patrol-shipwright`.

**User Stories**:
- As an owner, I want cron-created work to show up in sessions so I see what is waiting on me.

**Requirements**:
- Applies in both `TaskService.create()` and `bulk()`, before the existing Session upsert, so the Session row is created in the same transaction.
- An explicit non-blank `session` on the task always wins; the rule never overrides it.
- `repo-slug` is the last path segment of `repo`, lowercased. The whole slug is lowercased and must match `^[a-z][a-z0-9-]{0,63}$`; if it does not, the task is created with no session and a warning is logged (never a failed create).
- No cron skill changes are required: current skills already stamp `originKind: "cron"` and `originRef`.

**Acceptance Criteria**:
- [ ] A task created via `create()` and via `bulk()` with `originKind: "cron"`, `originRef: "error-patrol"`, `repo: "app-vitals/shipwright"` and no session gets `session: "error-patrol-shipwright"` and a Session row.
- [ ] A task with an explicit session keeps it; a task with a non-cron origin or a blank `originRef` or `repo` gets no derived session.
- [ ] An `originRef` that yields an invalid slug creates the task with no session and logs a warning.
- [ ] `GET /sessions?state=waiting` includes a cron session once one of its tasks is blocked or `hitl`.

**Technical Considerations**: A pure helper (`deriveCronSession`) keeps the rule unit-testable; both write paths call it. `bulk()` is also used by the plan endpoint, so the explicit-session-wins check matters there.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/task-service.ts` — `create()` (~line 1166) and `bulk()` (~line 1335)
- `app-vitals/shipwright`: `task-store/src/session-service.ts` — `upsert()` reused unchanged
- `app-vitals/shipwright`: `task-store/src/task-service.unit.test.ts`, `task-service.integration.test.ts`

**Testing Strategy**: Layer: unit for the slug rule; integration for create/bulk with a real database.

---

### Feature 2: Backfill existing open cron tasks (API)

**Priority**: High
**Description**: A task-store API endpoint assigns the derived session to existing open tasks that have none, so today's waiting work appears. It is an endpoint rather than a script, so it can be run against production without shell access.

**Requirements**:
- Covers open (not done, deployed, merged, cancelled or released) tasks with no session that have `originKind: "cron"`, or legacy tasks with no `originKind` whose `source` is `error-fix` (mapped to `originRef` `error-patrol`).
- Uses the same helper as Feature 1; idempotent (re-running changes nothing); creates the Session rows.
- Does not touch closed tasks, and logs counts per resulting session.
- Exposed as an admin-only task-store route (like the system-cron routes), for example `POST /sessions/backfill-cron`, with a `dryRun` flag. The exact path and auth scope are settled when planning.
- Run once against production after deploy; the response reports counts per resulting session.

**Acceptance Criteria**:
- [ ] With `dryRun: true` the endpoint returns the sessions and counts it would create and writes nothing.
- [ ] A non-admin token gets a `403`.
- [ ] Re-running after a real run changes nothing.
- [ ] Integration test seeds cron, legacy `error-fix` and closed tasks and asserts only the open ones are assigned.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/routes/` — new admin-only backfill route (follow the system-cron routes' auth)
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `generate-spec.ts` — route schema
- `app-vitals/shipwright`: `task-store/src/task-service.ts` — shared helper

**Testing Strategy**: Layer: integration — real database, seeded rows; smoke for the route's auth and response shape.

---

### Feature 3: Skill and docs reflect cron sessions

**Priority**: Medium
**Description**: The task-store skill's cron-origin convention states that cron tasks get a derived session `{originRef}-{repo-slug}` and that these sessions appear in `GET /sessions` and "what's waiting" answers.

**Acceptance Criteria**:
- [ ] `SKILL.md` documents the rule, the explicit-session-wins exception and the invalid-slug behavior.
- [ ] `SKILL.content.test.ts` asserts it.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/SKILL.md` — Cron origin convention (~line 207)
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/SKILL.content.test.ts`

**Testing Strategy**: Layer: unit — content test.

---

## Technical Constraints
- The derivation happens inside the task-store write transaction; a failure to derive must never fail the task create.
- No change to existing explicit-session behavior and no migration of closed tasks.
- Keep the rule in one helper shared by `create()`, `bulk()` and the backfill.

## Scope

**In Scope**:
- Server-side session derivation for cron-origin tasks, the open-task backfill API, and the skill note.

**Out of Scope**:
- Owners for cron sessions (they appear in the unowned group for now).
- Retention or archiving behavior for cron sessions (to be checked when planning).
- Admin UI changes (cron sessions render like any other session).
- Standalone skills that use `originKind: "skill"` (for example standalone `test-fix`).
- Changing `originRef` names (`error-patrol` stays).

## Priorities & Sequence

Feature 1 first. Feature 2 uses Feature 1's helper. Feature 3 documents the shipped behavior, so it comes last.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1 Derive session on create | unit + integration | slug rule is pure; both write paths need a real database |
| 2 Backfill API | integration + smoke | real database, seeded rows; route auth and response shape |
| 3 Skill docs | unit | static markdown content test |

## Resolved Decisions

- **Session granularity**: one session per cron type per repo. — Rationale: owner's choice, made after seeing that it can create up to about 35 sessions (11 repos × several cron types).
- **Server-side derivation**: the task store sets the session at create/bulk; cron skills do not change. — Rationale: owner's choice; one place, and a new cron is covered automatically. Current skills already stamp the origin fields consistently.
- **Slug**: `{originRef}-{repo-slug}`, lowercased; an invalid result skips the rule with a warning instead of failing the create. — Rationale: proposed default _(can be revisited)_.
- **Backfill is an API endpoint**: an admin-only task-store route with `dryRun`, not a script. — Rationale: owner's direction.
- **Backfill scope**: open tasks only, including legacy `source: "error-fix"` tasks mapped to `error-patrol`. — Rationale: proposed default; the legacy 8 are a quarter of today's open error work _(can be revisited)_.
- **Cron session owners**: none for now; they show in the unowned group. — Rationale: proposed default; owner assignment is a separate decision _(can be revisited)_.

## Success Criteria

After deploy and the one-time backfill, the sessions page and `GET /sessions?state=waiting` show the open cron work (error patrol, agent readiness and others) as sessions named `{cron}-{repo}`, new cron tasks get a session automatically with no skill changes, and "what's waiting on me?" includes them in the unowned group. Unit, integration and content tests pass.
