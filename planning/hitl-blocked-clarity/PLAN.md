# Plan: hitl-blocked-clarity

Clarify the two flags. **hitl** is intentional: a human executes the work, and it exists only on a task. **blocked** means the automation cannot move forward, on a task or a PR, and it goes on the work item the command or skill is operating on.

Source: an audit of the task-store service, its routes, the agent candidate providers and every plugin command and skill. Out of scope: the `needs-review:` blocked route in the scan/fix skills (undecided; leave as is).

## Design

**Business logic / plugin.** `patch` and `merge` operate on a PR, so they block the PR record (`PATCH /prs/{id}` with `blocked: true` + `blockedReason`), never the linked task. The task-first-then-PR-fallback pattern in `commands/references/escalation-pattern.md` and `commands/merge.md` becomes PR-only. Patch's escalation check (6b.6) keeps reading both signals, so existing task blocks still stop CI-fix dispatch.

**APIs / task-store.** `stale-claim-reaper.ts` auto-block sets `status=blocked` only, matching `recordSkip`. No endpoint changes; `POST /tasks/:id/unblock` already never touches `hitl`.

**Agent providers.** `review`, `patch` and `merge` candidate providers already skip a PR whose own record is `blocked`, so moving escalation to the PR record needs no new reader. `isTaskBlockedForDispatch` and `mergeLinkedTasks` (`agent/src/coding/check-helpers.ts`) stop treating a linked task's `hitl` as a PR block; they keep `status === "blocked"`. `hitl` stays a task-only gate (`ready.ts`, `blocked-by.ts`).

**Migration risk.** An existing task with `hitl:true` and an open linked PR stops gating that PR. Task 1.2 includes a one-time query for such tasks and records the result in the PR.

**DB.** No schema change. Comment text only.

**Tests.** Content tests for the plugin markdown, unit tests for the reaper and the provider helpers.

## Decisions

- Remove linked-task `hitl` as a PR gate (Dan, 2026-12-19).
- Three tasks: plugin escalation (1.1), reaper + provider gate (1.2), docs/text (1.3).

## Tasks

| Task | Title | Depends on | Blocks | HITL |
|------|-------|-----------|--------|------|
| hitl-blocked-clarity-1.1 | fix: block the PR record, not the linked task, on patch and merge escalation | none | 1.3 | |
| hitl-blocked-clarity-1.2 | fix: drop hitl as an auto-block and PR gate | none | 1.3 | |
| hitl-blocked-clarity-1.3 | docs: state the hitl vs blocked rule and fix stale wording | 1.1, 1.2 | none | |

## Dependency Map

```
[START]
  ├─ hitl-blocked-clarity-1.1 (no deps)
  └─ hitl-blocked-clarity-1.2 (no deps)
        └─ hitl-blocked-clarity-1.3 (needs 1.1, 1.2)
```

All three tasks are safe to deploy standalone: yes. Task 1.2's provider change is the only behavior change; it is guarded by the migration check above.
