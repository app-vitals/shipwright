# Plan — error-clustering

## Pass 1 — 2026-11-30 — specs 1

### Design
**F1 — generic metadata merge-patch.** In `TaskService.update()` (`task-store/src/task-service.ts:1478`), when the PATCH body carries `metadata` (a plain object), take `SELECT … FOR UPDATE` on the task row inside the existing transaction, read the current `metadata`, apply a pure RFC 7396 `mergePatch(existing, patch)` (objects merge recursively, `null` deletes a key, arrays replace), and write the merged value. A non-object `metadata` body is a 400. `metadata: null` in the body is rejected-or-clears per OpenAPI note (decided in task: explicit null clears the whole column, matching RFC 7396 at the root). The lock is taken only when `metadata` is present, so other PATCHes are unaffected. `routes/tasks.ts` (`TASK_PATCH_FIELDS`) already allows `metadata`; the OpenAPI schema (`openapi-schemas.ts`) and the task-store skill (`SKILL.md`, `references/task-schema.md`) document merge semantics and the one-top-level-key-per-writer convention. `task-transition-diff` keeps diffing `metadata`.

**F2/F3 — hinting, dedup, confirm.** A pure helper `plugins/shipwright/scripts/error-patrol/cluster.ts` (next to `repo-filter.ts`) exports `isIssueActive(issueId, activeTasks)` (existing id/prefix rule OR `metadata.errorPatrol.memberIssueIds` contains it) and small builders for `errorPatrol` metadata. `error-fix/SKILL.md` Step 3 uses it; a new hinting step (agent judgment, named examples only) writes `metadata.errorPatrol.relatedIssueIds` on both tasks of a suspected pair via the F1 merge-patch, active tasks only. A new triage section documents confirm: oldest `createdAt` survives, `memberIssueIds` = union incl. the survivor's own original issue id, confirmed ids cleared from `relatedIssueIds`, absorbed tasks `cancelled` with `note: "Merged into {survivorId}"`.

**F4 — error-resolve.** `error-resolve/SKILL.md` resolves every `memberIssueIds` entry (falling back to the task's own issue id when absent) only at deployed/done.

### Tasks
| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| error-clustering-1.1 | — | 2.1 | |
| error-clustering-2.1 | 1.1 | 2.2 | |
| error-clustering-2.2 | 2.1 | 3.1 | |
| error-clustering-3.1 | 2.2 | — | |

```
[START]
  └─ error-clustering-1.1: metadata merge-patch (task-store)
        └─ error-clustering-2.1: hinting + dedup helper (bundle: feat/error-clustering-hint-confirm)
              └─ error-clustering-2.2: confirm flow (same bundle)
                    └─ error-clustering-3.1: error-resolve members
```

### Breaking Change Safety
`PATCH /tasks/:id` `metadata` changes from replace to merge. Audit: 0 of the first 1000 tasks have non-null `metadata`; no repo code writes task `metadata` (only the PATCH allowlist and the transition-diff field list reference it). Safe to deploy standalone: yes, for every task (2.1–3.1 are additive skill and helper changes; the new metadata shape is read only by the new code).

### Spec-Level Carry-Through
Success criteria 1–5 are forced by tasks 1.1, 2.1, 2.2 and 3.1 acceptance criteria. Criterion 6 (real TLS family 4N/71/72/74) is forced by the fixture ACs in 2.1 (hints on all four) and 2.2 (no refile after confirmed merge).
Not carried: none.

### Decision Log
- F1 concurrency: row lock (`SELECT … FOR UPDATE`) over SQL jsonb merge — chosen by Dan; jsonb `||` is shallow.
- Bundle 2.1 + 2.2: same file (`error-fix/SKILL.md`), same PR; 2.2 inherits sonnet.
