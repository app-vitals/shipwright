# Plan: one-shot-evidence

## Pass 1 — 2026-12-18 — specs 1

Home repo `app-vitals/shipwright`. Spec: `SPEC-0001.md`. Record-only: no loop behaviour changes.

### Design

- **Schema (task-store):** nullable additive columns, one migration per task, no backfill. `ReviewFinding`: `severity`, `category`, `confidence`, `threadId`, `criteriaCoverage`. `ReviewerOutcome` (pass level), `Task`, `PullRequest`: `stampPluginVersion`, `stampModel` (first write wins, copying `document-service.ts`; named distinctly because `Task.model` is the plan-session tier and `ReviewerOutcome.model` is per reviewer). `PullRequest.taskId` (first write wins, copying `stampOrigin()`).
- **Outcome and entry point are derived on read** (`review-finding-read-service.ts`, `task-store-provider.ts`), never stored.
- **Thread id (decision, confirmed by Dave):** review Step 11b makes one GraphQL call after posting to read thread ids for the posted inline comments, and the pass payload carries them. Step 5.5 backfill is not used.
- **Patch `resolved` ledger entries:** `source: "patch"`, `disposition: "resolved"`, `ref` = `threadRef`, evidence = fixing sha. `compute-unaddressed-findings.ts` must ignore them (regression test on existing fixtures).
- **Reasons and proofs:** `[missed-step:<id>]` already parsed by `agent/src/coding/stated-reasons.ts`; add `[step-ran:<id>] <result>` to the same parser, a `selfReported` proof kind, and counts `skippedWithReason` / `skippedNoReason` (sum = `skipped`). Review 10.4 is judged from `privateScanStatus`.
- **Feature 6:** the agent run row (`app-vitals/agent`, `admin/prisma/schema/schema.prisma`) already holds `pluginVersion`, but that is per run not per record, so per-record stamp columns are still added as the spec requires.
- **Unmeasured steps kept:** none planned; 5.2 must clear every `unmeasured` proof kind in review, dev-task and patch JSON.
- **Breaking changes:** none (additive nullable columns, new CSV columns appended).
- Each CSV/API change regenerates `openapi.json` and `docs/mcp-tools.md`.

### Tasks

| Task | Title | Depends on | Layer | Cx | Model |
|---|---|---|---|---|---|
| 1.1 | store severity, category, confidence on findings | — | API | 4 | sonnet |
| 1.2 | findings CSV: severity, category, confidence | 1.1 | API | 2 | haiku |
| 2.1 | store thread id via Step 11b | 1.1 | API | 4 | sonnet |
| 2.2 | patch writes resolved ledger entries | — | CLI | 3 | sonnet |
| 2.3 | derive finding outcome; thread_id/outcome CSV | 1.2, 2.1, 2.2 | API | 4 | sonnet |
| 3.1 | stamp human origin; PullRequest.taskId at pr_open | — | API | 4 | sonnet |
| 3.2 | entry_point, byEntryPoint, CSV, dashboard | 3.1 | API | 4 | sonnet |
| 4.1 | gate retry prompt asks for reasons | — | Background | 2 | haiku |
| 4.2 | skippedWithReason/NoReason counts | — | API | 3 | sonnet |
| 5.1 | selfReported proof kind, step-ran parser, 10.4 | 4.1 | Background | 4 | sonnet |
| 5.2 | step-ran lines for nine steps; no unmeasured | 5.1, 4.2 | CLI | 3 | sonnet |
| 6.1 | stamp on review pass, task, patch record | 2.1 | API | 4 | sonnet |
| 6.2 | plugin_version in three CSVs | 6.1, 3.2, 4.2 | API | 2 | haiku |
| 7.1 | criteriaCoverage from verifier; store; CSV | 1.2, 2.1, 6.1 | API | 4 | sonnet |

```
[START]
 ├─ 1.1 ─┬─ 1.2 ─┬─ 2.3 (also 2.1, 2.2)
 │       ├─ 2.1 ─┼─ 6.1 ── 6.2
 │       │       └─ 7.1 (also 1.2, 6.1)
 ├─ 2.2 ─┘
 ├─ 3.1 ── 3.2 ── 6.2
 ├─ 4.1 ── 5.1 ── 5.2
 └─ 4.2 ── 5.2, 6.2
```

Ordering: 2.1, 6.1 and 7.1 touch the same pass service and schema, so they are chained (2.1 → 6.1 → 7.1) to avoid conflicts; 7.1 depends on 6.1 for that reason. All other tasks are `Safe to deploy standalone: yes`.

### Not carried

- "`task ci` passes" style gates: enforced by the merge gate.
- Public dashboard shows none of the new fields: honoured by adding nothing to public routes (stated in every CSV/dashboard task).

## Decision Log

- Thread id capture: Step 11b GraphQL call (Dave confirmed).
- Priority: medium on every task.
