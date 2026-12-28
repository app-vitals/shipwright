# Plan: server-derived-pr-fields

Home repo: `app-vitals/shipwright`. No separate spec; scope came from a planning conversation.

## Pass 1 — 2026-12-16 — specs none

### Goal
Stop asking the agent to write PR telemetry that GitHub can tell us. Derive it server-side in the PR-state reconciler (`agent/src/coding/pr-state-reconciler.ts`), then delete the agent-side prompt text. Core reconciler loops call one named hook per derivation and hold no business logic inline.

### Findings (code, not docs)
- `commitsAtOpen`: already derived. `fetchCountAtOpen` counts commits up to the PR's GitHub `created_at` for shipwright-origin records, on the open scan and in the merge PATCH (which carries `commitsAtMerge` too). The agent write in dev-task Step 9 and hitl is redundant.
- Task `pr` / `prCreatedAt`: a real gap. The reconciler backfills `task.pr` only on the merge-heal path (single-task branches). Nothing links it while the PR is open. Step 10 still sends `pr` (the `pr_open` transition requires it); only Step 9's early duplicate PATCH is removable. Today's `prCreatedAt` is the agent's wall clock; GitHub's `created_at` is more accurate.
- `githubReviewId`: has a consumer. The human-friction pass uses recorded review ids to tell agent reviews from human ones, falling back to agent logins. Re-review dedupe does not use it (it keys on `reviewState` + `reviewedCommitSha` vs `headRefOid`). Patch and merge do not use any of these fields.

### Design
Business logic (all in `pr-state-reconciler.ts`, same file, named hooks, each called by one line from the existing loop):
- `derivePrTelemetry(deps, record)`: per-PR-record hook. Takes over `commitsAtOpen` (moved out of `reconcileRecord`) and is the home for later per-record derivations.
- `deriveTaskPrLink(deps, task)`: per-task hook. For an `in_progress` or `pr_open` task with `pr` null and a `branch`, look up the open PR whose head ref is that branch. Link `pr` and `prCreatedAt` (GitHub `created_at`). Skip when more than one task shares the branch or scope resolution is degraded (same guard as the existing branch-fallback heal), and carry over its `hasStarted` check. The store rejects `pr_open` with a null `pr`, and the reconciler loop lists only `pr_open` tasks, so the hook never sees its targets from that list: task 1.2 adds a separate paged `in_progress` task scan (same paging as the `pr_open` batch) that feeds the hook.
- `deriveReviewPassIds(deps, record)`: for review passes with a null `githubReviewId` and a `commit:<sha>` key, find the agent-login review whose `commit_id` equals that sha and PUT the id (idempotent, first write wins). Cycle-keyed passes are skipped.
APIs / DB: no schema change; uses existing `PATCH /tasks/:id`, `PATCH /prs/:id` and the review-id PUT.
Views: none.

### Sequencing
Hooks ship first; prompt deletions depend on them with plain edges. `@deployed` was not used: recent shipwright tasks reach `merged` with no `deployedAt` (latest stamped 2026-09-15), so a flagged edge would block forever. The runtime image carrying the hooks rolls out separately from the plugin text; the agent-side writes stay in place until the deletion tasks run.

### Tasks
| Task | Depends on | Notes |
|---|---|---|
| server-derived-pr-fields-1.1 refactor: derivePrTelemetry hook, commitsAtOpen moved in | none | pins that the merge PATCH carries both counts |
| server-derived-pr-fields-1.2 feat: deriveTaskPrLink | 1.1 | adds the paged `in_progress` task scan + `hasStarted` guard; closes the open-PR gap |
| server-derived-pr-fields-1.3 feat: deriveReviewPassIds | 1.1 | keeps friction attribution working |
| server-derived-pr-fields-2.1 refactor: drop Step 9 pr/commitsAtOpen writes (dev-task, hitl) | 1.1, 1.2 | Step 10 keeps `pr` but drops `prCreatedAt` (the agent-clock value would overwrite the hook's GitHub `created_at`; only `causedByPr` is first-write-wins on `PATCH /tasks/:id` today) |
| server-derived-pr-fields-2.2 refactor: drop review Step 11 item 9 PUT | 1.3 | |

### Breaking Change Safety
Additive hooks first, removals after, and each removal depends on its replacement: safe. `commitsAtOpen` and review ids are derived idempotently. Task `pr`/`prCreatedAt` are not first-write-wins on `PATCH /tasks/:id` (only `causedByPr` is), so during the overlap the agent's Step 10 `prCreatedAt` can overwrite the hook value until task 2.1 drops it; the `pr` value is the same PR either way.

### Out of scope
Verification-checks wrapper, MCP `task_handoff` tool, broker audit tagging.

### Decision Log
None (interactive pass).
