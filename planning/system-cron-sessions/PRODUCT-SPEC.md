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
- `update()` (PATCH `/tasks/:id`) also upserts the Session row when a non-blank `session` is set, in the same transaction. Today it does not, so a session set by PATCH leaves a task with no Session row and the sessions list (which starts from Session rows) would not show it.

**Acceptance Criteria**:
- [ ] A task created via `create()` and via `bulk()` with `originKind: "cron"`, `originRef: "error-patrol"`, `repo: "app-vitals/shipwright"` and no session gets `session: "error-patrol-shipwright"` and a Session row.
- [ ] A task with an explicit session keeps it; a task with a non-cron origin or a blank `originRef` or `repo` gets no derived session.
- [ ] `PATCH /tasks/{id}` with a non-blank `session` creates the Session row, and the session then appears in `GET /sessions`.
- [ ] An `originRef` that yields an invalid slug creates the task with no session and logs a warning.
- [ ] `GET /sessions?state=waiting` includes a cron session once one of its tasks is blocked or `hitl`.

**Technical Considerations**: A pure helper (`deriveCronSession`) keeps the rule unit-testable; both write paths call it. `bulk()` is also used by the plan endpoint, so the explicit-session-wins check matters there.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/task-service.ts` — `create()` (~line 1166), `bulk()` (~line 1335) and `update()` (~line 1465, no session upsert today)
- `app-vitals/shipwright`: `task-store/src/session-service.ts` — `upsert()` reused unchanged
- `app-vitals/shipwright`: `task-store/src/task-service.unit.test.ts`, `task-service.integration.test.ts`

**Testing Strategy**: Layer: unit for the slug rule; integration for create/bulk with a real database.

---

### Feature 2: Backfill open cron tasks (agent-run, no new code)

**Priority**: High
**Description**: An agent assigns the derived session to today's open cron tasks that have none, using the existing task API. It does not need to be perfect and there is no script or new endpoint.

**Requirements**:
- Open tasks only (not done, deployed, merged, cancelled or released): `originKind: "cron"`, or legacy tasks with no origin whose `source` is `error-fix` (treated as `originRef: "error-patrol"`).
- For each, the agent sets `session` to `{originRef}-{repo-slug}` with `PATCH /tasks/{id}`, following the same rule as Feature 1, and reports the resulting sessions and counts.
- This relies on Feature 1's requirement that a PATCH setting a session also creates the Session row. Without it, the PATCHed tasks would not appear in the sessions list.
- Run once after Feature 1 is deployed; closed tasks are left alone.

**Acceptance Criteria**:
- [ ] After the run, `GET /sessions?state=waiting` lists the cron sessions that have blocked or `hitl` tasks.
- [ ] The run's report lists each session and the task ids assigned; no closed task is changed.
- [ ] This is a recorded manual or agent step on the task, not code, so it has no automated test of its own; Feature 1's PATCH test covers the mechanism.

**Testing Strategy**: Layer: none for the run itself; the PATCH behavior is covered under Feature 1 (integration).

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
- Server-side session derivation for cron-origin tasks, the PATCH session upsert, an agent-run backfill of open tasks, and the skill note.

**Out of Scope**:
- Owners for cron sessions (they appear in the unowned group for now).
- Retention or archiving behavior for cron sessions (to be checked when planning).
- Admin UI changes (cron sessions render like any other session).
- Standalone skills that use `originKind: "skill"` (for example standalone `test-fix`).
- Changing `originRef` names (`error-patrol` stays).

## Priorities & Sequence

Feature 1 first. Feature 2 (the agent-run backfill) happens after Feature 1 is deployed. Feature 3 documents the shipped behavior, so it comes last.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1 Derive session on create | unit + integration | slug rule is pure; both write paths need a real database |
| 2 Backfill (agent-run) | none | one-off agent step; the PATCH mechanism is tested under Feature 1 |
| 3 Skill docs | unit | static markdown content test |

## Resolved Decisions

- **Session granularity**: one session per cron type per repo. — Rationale: owner's choice, made after seeing that it can create up to about 35 sessions (11 repos × several cron types).
- **Server-side derivation**: the task store sets the session at create/bulk; cron skills do not change. — Rationale: owner's choice; one place, and a new cron is covered automatically. Current skills already stamp the origin fields consistently.
- **Slug**: `{originRef}-{repo-slug}`, lowercased; an invalid result skips the rule with a warning instead of failing the create. — Rationale: proposed default _(can be revisited)_.
- **Backfill is an agent-run step, not code**: no script and no new endpoint; open tasks only; it does not need to be perfect. — Rationale: owner's direction (about 32 open tasks; an agent can do it with the existing API).
- **PATCH creates the Session row**: `update()` upserts the session when a non-blank session is set. — Rationale: proposed default; found in the code that the agent-run backfill would otherwise leave sessions invisible _(can be revisited)_.
- **Backfill scope**: legacy `source: "error-fix"` tasks are included, mapped to `error-patrol`. — Rationale: proposed default; the legacy 8 are a quarter of today's open error work _(can be revisited)_.
- **Cron session owners**: none for now; they show in the unowned group. — Rationale: proposed default; owner assignment is a separate decision _(can be revisited)_.

## Success Criteria

After deploy and the one-time backfill, the sessions page and `GET /sessions?state=waiting` show the open cron work (error patrol, agent readiness and others) as sessions named `{cron}-{repo}`, new cron tasks get a session automatically with no skill changes, and "what's waiting on me?" includes them in the unowned group. Unit, integration and content tests pass.
