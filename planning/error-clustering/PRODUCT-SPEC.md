<!-- shipwright: session=error-clustering repos=app-vitals/shipwright spec=0001 -->
# Error Clustering — Product Specification

**Date**: 2026-11-30
**Session**: error-clustering
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Error patrol files one task per Sentry issue, so a single incident or root cause becomes many tasks. This adds cluster *hints* to error patrol: it flags suspected-related open tasks on both sides, a human confirms during queue triage, and confirmed clusters are tracked so patrol never refiles a member and `error-resolve` closes every member together. Auto-merging is a later step, once hints prove accurate.

## Problem Statement

`error-fix` dedups on a single Sentry issue id (Step 3: a task id equal to or prefixed `error-{issueId}`). Related issues therefore each get their own task. Two real patterns: the same error at different call sites (VITALS-OS-4N/71/72/74, all `net/http: TLS handshake timeout`; the pool family 5T/5S/6J), and different errors from one incident (6J Prisma "unable to start a transaction" and 6H agent ECONNRESET, 4s apart, one task-store blip). The queue fills with near-duplicates that a human must recognize and reconcile by hand.

## Users & Context

Shipwright operators (e.g. the co-founders) triaging the `error-patrol-<repo>` session queue, and the `error-fix` / `error-resolve` skills that run unattended. Goal: one task per incident to fix, with the grouping suggested by the tool, not spotted by the human.

---

## Features

### Feature 1: Generic task metadata merge-patch

**Priority**: High
**Description**: `PATCH /tasks/:id` with `metadata` merges instead of replacing the whole column, so independent writers owning different top-level keys never clobber each other. Generic: not specific to error patrol.

**User Stories**:
- As a skill author, I want to write my own namespaced key in `metadata` without overwriting other writers' keys.

**Requirements**:
- `metadata` in a PATCH body follows RFC 7396 JSON Merge Patch: objects merge recursively, `null` deletes a key, arrays are replaced wholesale.
- The behavior change from replace to merge is documented in the OpenAPI schema and in the task-store skill (`SKILL.md` / `references/task-schema.md`), including the convention that each writer owns one top-level key.
- Audit result recorded: no current caller writes task `metadata` (0 of the first 1000 tasks have it; the only references are the PATCH allowlist and the transition-diff field list).

**Acceptance Criteria**:
- [ ] PATCH `{metadata:{a:{b:1}}}` then `{metadata:{a:{c:2}}}` yields `{a:{b:1,c:2}}`
- [ ] PATCH `{metadata:{a:null}}` removes key `a`; arrays replace rather than concatenate
- [ ] PATCH on a task with `metadata: null` creates the object; a non-object `metadata` body is a 400
- [ ] The OpenAPI schema and `task-store` skill document the merge rules
- [ ] `task-transition-diff` still records `metadata` changes correctly after the merge

**Technical Considerations**: Merge must happen inside the same transaction as the update in `TaskService.update` (`task-service.ts:1478`) to avoid a read-modify-write race between concurrent patrol runs.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/routes/tasks.ts` — PATCH handler, `TASK_PATCH_FIELDS`
- `app-vitals/shipwright`: `task-store/src/task-service.ts` — `update()` merge
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts` — `metadata` field docs
- `app-vitals/shipwright`: `task-store/src/task-transition-diff.ts` — metadata diffing
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/SKILL.md`, `references/task-schema.md` — documented rules

**Testing Strategy**: Layer: integration — merge semantics run against the real DB through `TaskService`; unit tests for the pure merge function.

---

### Feature 2: Cluster hints and dedup in error-fix

**Priority**: High
**Description**: `error-fix` scans open tasks and, using agent judgment, writes suspected relations as `metadata.errorPatrol.relatedIssueIds` on both tasks of a pair. Dedup also treats an issue as active when its id is in any active task's `metadata.errorPatrol.memberIssueIds`.

**User Stories**:
- As a triager, I want patrol to point out suspected-related tasks so I don't have to recognize them.
- As an operator, I want a confirmed member never refiled as a new task.

**Requirements**:
- `metadata.errorPatrol = { memberIssueIds: string[], relatedIssueIds: string[] }`, owned by error patrol (Feature 1's merge-patch is used to write it).
- Hinting guidance is general instructions, not fixed thresholds. Named examples only: normalized-message match (strip ids, hashes, numbers, hosts), event-time proximity, shared dependency. The skill points to Sentry's grouping docs for background.
- Hints are suggestions only: never auto-merge. Hints are written on both tasks, and only against **active** tasks (an already deployed/done survivor is not hinted, so regressions look like fresh work).
- A new issue matching a confirmed cluster files its task as usual, with hints on it and on the survivor.
- Step 3 dedup: an issue is already active if its id appears in `memberIssueIds` of any active error-fix task, in addition to the existing id/prefix rule.

**Acceptance Criteria**:
- [ ] Skill content test asserts the hinting step, the metadata shape and the "never auto-merge" rule
- [ ] Dedupe test: an issue whose id is in an active task's `memberIssueIds` is skipped with a "task already active" line and not queued
- [ ] Fixture run over the TLS family (4N, 71, 72, 74) produces `relatedIssueIds` on all four tasks
- [ ] A pending `relatedIssueIds` hint never changes dedup behavior (only `memberIssueIds` does)

**Technical Considerations**: Dedup logic currently lives as prose in `skills/error-fix/SKILL.md` Step 3. The dedup test needs a testable seam (a small pure helper in `plugins/shipwright/scripts/error-patrol/`, next to `repo-filter.ts`) rather than testing prose.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/skills/error-fix/SKILL.md` — new hinting step; Step 3 dedup
- `app-vitals/shipwright`: `plugins/shipwright/skills/error-fix/SKILL.content.test.ts` — content assertions
- `app-vitals/shipwright`: `plugins/shipwright/scripts/error-patrol/` — pure dedup helper + test

**Testing Strategy**: Layer: unit — dedup is pure logic over task lists; plus the skill content test. Fixture check for hint output.

---

### Feature 3: Confirm flow during triage

**Priority**: Medium
**Description**: When a human confirms a suspected cluster during queue triage, the oldest task survives. Its `memberIssueIds` is set to every member's issue id, including its own original issue id. Absorbed tasks are cancelled with a pointer to the survivor.

**User Stories**:
- As a triager, I want confirming a cluster to leave exactly one task and a durable record so patrol stays quiet about the rest.

**Requirements**:
- Survivor = the oldest task in the cluster (`createdAt`); the human checks in-progress/merged state during triage, so the skill has no status logic.
- On confirm: PATCH survivor `metadata.errorPatrol.memberIssueIds` (union of all members incl. its own original id), clear confirmed ids from `relatedIssueIds`; absorbed tasks get `status: cancelled` and `note: "Merged into {survivorId}"`.
- Survivor's task id never changes (no task-id collision impact).
- Documented as a triage procedure in the error-fix skill (Slack triage via the agent; no admin UI in v1).

**Acceptance Criteria**:
- [ ] Skill content test asserts the survivor rule (oldest), own-id inclusion and the cancel-with-pointer step
- [ ] After a confirmed merge, an `error-fix` fixture run files no task for any member id

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/skills/error-fix/SKILL.md` — triage/confirm section

**Testing Strategy**: Layer: unit — skill content test and the dedup helper from Feature 2.

---

### Feature 4: error-resolve resolves all cluster members

**Priority**: Medium
**Description**: When the survivor task reaches deployed/done, `error-resolve` resolves every `memberIssueIds` Sentry issue, not just the task's own.

**Requirements**:
- Resolve all `memberIssueIds` only on deployed/done (never merged, released or pr_open), as today.
- A member that later regresses refiles as a new issue and is hinted back to the survivor if still open.

**Acceptance Criteria**:
- [ ] Skill content test asserts all members are resolved and none before deployed/done
- [ ] Fixture run: a survivor with 3 members at `deployed` issues 3 resolve calls; at `merged` issues none

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/skills/error-resolve/SKILL.md` — member resolution
- `app-vitals/shipwright`: `plugins/shipwright/skills/error-resolve/SKILL.content.test.ts`

**Testing Strategy**: Layer: unit — skill content test plus fixture over member-list handling.

---

## Technical Constraints
- Merge-patch changes the semantics of an existing PATCH field; no current writer depends on replace (audited), documented as a behavior change.
- Metadata namespacing: each writer owns one top-level key (`errorPatrol` for this feature).
- Hints are suggestions; only a human confirmation changes `memberIssueIds`.

## Scope

**In Scope**:
- Generic metadata merge-patch; hinting and dedup in `error-fix`; confirm flow (Slack triage); `error-resolve` over members.

**Out of Scope**:
- Auto-merging clusters (confirmation stays human; revisit once hints prove accurate)
- Changing Sentry grouping (fingerprint rules, merging issues in Sentry)
- An admin UI for hints or merging
- Retro-clustering of already-closed tasks

## Priorities & Sequence

Feature 1 first (generic merge-patch). Feature 2 depends on 1. Feature 3 depends on 2. Feature 4 depends on 3 (needs `memberIssueIds`).

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1 Metadata merge-patch | integration | Real DB via TaskService; pure merge fn unit-tested |
| 2 Hints and dedup | unit | Pure dedup helper + skill content test |
| 3 Confirm flow | unit | Skill content test; reuses the dedup helper |
| 4 error-resolve members | unit | Skill content test + fixture |

## Resolved Decisions

- **Clustering mode**: Hint-only; human confirms in queue triage. — Rationale: a wrong auto-merge hides a distinct bug; automation comes once hint accuracy is proven.
- **Hint placement**: In the tasks themselves (`metadata`), written on both tasks of a pair by scanning open tasks. — Rationale: durable, visible in the task, no new store.
- **Cluster tracking**: Survivor holds `metadata.errorPatrol.memberIssueIds` (incl. its own original id); absorbed tasks cancelled; dedup matches on any member id. — Rationale: single source of truth, no extra board noise.
- **Metadata owner**: Nested under an `errorPatrol` key. — Rationale: the owner of each metadata key is explicit.
- **Merge-patch**: RFC 7396 on the existing `PATCH /tasks/:id` `metadata` field; generic, rules in the OpenAPI schema and task-store skill. — Rationale: audit shows no current writer; avoids a second endpoint.
- **Signals**: General agent guidance (normalized message, time proximity, shared dependency as examples), no thresholds. — Rationale: start simple; Sentry's own grouping is fingerprint plus AI similarity.
- **Survivor**: Oldest task; triage checks in-progress/merged status. — Rationale: predictable; the human sees status anyway.
- **New issue vs confirmed cluster**: File normally with hints both sides; regressions of done/deployed survivors get no hint. — Rationale: keeps the human-confirm model consistent.
- **Resolve**: `error-resolve` resolves all members on deployed/done. — Rationale: cluster is one incident.

## Success Criteria

- Merge-patch semantics are tested and documented (Feature 1).
- `error-fix` hints related open tasks on both sides and skips any issue already in an active task's `memberIssueIds`, with the dedupe test passing.
- Confirming a cluster leaves one oldest task holding all member ids, absorbed tasks cancelled with a pointer.
- `error-resolve` resolves every member only once the survivor is deployed or done.
- Running the flow on the real TLS family (VITALS-OS-4N, 71, 72, 74) hints all four and files nothing new after a confirmed merge.
