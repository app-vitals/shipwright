# Plan: pipeline-friction

Home repo: `app-vitals/shipwright` (sole target). Spec: `PRODUCT-SPEC.md` (spec 1).

## Pass 1 — 2026-12-12 — specs 1

### Technical design

**Approach.** Recording only, additive. The task store gets two new tables (`BlockEpisode`, `CiCheckResult`) and a few nullable columns on `PullRequest`, one migration per feature, each with a migration integration test. Episodes are written by one injected, after-commit callback on the PR and task services. CI results are written by one new bounded pass on the agent's existing PR-state tick. Reads are list and summary routes kept off the MCP surface.

**Business logic (task-store).**
- F1: pure `deriveReasonCode(text, explicit?)` and `resolverFor(code)` over the seeded pattern table in the spec (first match wins, case-sensitive; prefix rows tested before substrings). Pure `episodeAction(before, after)` decides open, close or nothing from the combined change: a PR is blocked when `blocked` is true; a task is blocked when `status` is `blocked`. A terminal new status (`merged`, `cancelled`) decides `endedBy`; otherwise the actor and method decide `auto` or `human`. The reason at open wins. `main_red` texts carry a group key parsed from the base commit and failing check.
- F1 wiring: the PR and task services accept one optional `onTransition(before, after, method, actor)` callback (constructor dependency). The episode recorder is the only implementation. It runs after the update commits and swallows errors with a warning, so the update path never depends on it and runs unchanged when no callback is supplied. No registry, no event bus.
- F2: pure `workflowVerdict(attempts)`: first-attempt pass has no verdict; fail then pass is `flake`; fail then fail is `real`; fail with no rerun is `unknown`; cancelled or skipped is neither. The unit is the workflow (repo, commit, workflow name); failed job names are stored when the final conclusion is a failure. The PR result `baseRedAfterMerge` is true when a `post_merge` workflow ended in failure with a verdict other than `flake`; it is provisional until every run is terminal or the cap passes.
- F3: query module for the lists and summaries; percentiles computed in process over the window; the by-resolver summary reports `either` and `unknown` as their own buckets; the CI summary returns flake rate with its denominator and the `unknown` share.

**Agent.** A new pass on the shared PR-state reconciler tick (`agent/src/coding/pr-state-reconciler.ts`), next to `backfillMergeCounts`: bounded and paged over recently merged PRs with no checked-at time. Named constants: settle window 10 minutes after merge, time cap 60 minutes after merge, recency window 3 days. It lists runs on the PR's final head commit and merge commit, reads attempts for runs whose latest conclusion is not `success` or whose `run_attempt` is above 1, and sends results. It has a kill-switch env var and optional throttle like the census pass, documented in `docs/configuration-agent.md`. It is not a system cron: system crons are Claude-turn prompts.

**Plugin.** `merge.md` Step 4 sends the classifier result it already computes (optional field). `unblock.md` is unchanged. Task 1.1 adds a subset content test: for each seeded table row whose pattern `unblock.md` already lists, the test fails if `unblock.md` stops listing it, so the two do not drift. Rows sourced elsewhere (`ci_needs_human` from `patch.md`, `needs-review` from `learn-dream-tasks.ts`) are not checked, and the test itself satisfies the spec's "point at the shared code table".

**Testing.** Per spec: unit for the pure modules, integration (real database) for episodes, results, idempotency and migrations, smoke for route contracts, content tests for command wording. Time through an injected clock, GitHub through recorded fixtures, no module mocks.

### Tasks

| ID | Title | Layer | Deps | Hours | Cx | Model | Priority |
|----|-------|-------|------|-------|----|-------|----------|
| pipeline-friction-1.1 | feat: add reason-code and resolver derivation module | Shared | — | 3 | 3 | sonnet | medium |
| pipeline-friction-1.2 | feat: add block-episode table and open/close service | Database | 1.1 | 6 | 4 | sonnet | medium |
| pipeline-friction-1.3 | feat: record block episodes from an after-commit transition callback | Shared | 1.2 | 5 | 4 | sonnet | medium |
| pipeline-friction-2.1 | feat: add workflow CI flake-verdict module | Shared | — | 2 | 2 | haiku | medium |
| pipeline-friction-2.2 | feat: store CI workflow results and base-red on PR records | Database | 2.1 | 7 | 4 | sonnet | medium |
| pipeline-friction-2.3 | feat: record CI results from the PR-state check | Background | 2.2 | 6 | 4 | sonnet | medium |
| pipeline-friction-2.4 | feat: send the merge classifier result with CI results | CLI | 2.2 | 2 | 2 | haiku | medium |
| pipeline-friction-3.1 | feat: add block-episode list and summary reads | API | 1.2 | 5 | 3 | sonnet | medium |
| pipeline-friction-3.2 | feat: add CI result list and summary reads | API | 2.2 | 4 | 3 | sonnet | medium |

### Dependency Map

```
[START]
  ├─ 1.1 ── 1.2 ─┬─ 1.3
  │              └─ 3.1
  └─ 2.1 ── 2.2 ─┬─ 2.3
                 ├─ 2.4
                 └─ 3.2
```

| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| 1.1 | — | 1.2 | |
| 1.2 | 1.1 | 1.3, 3.1 | |
| 1.3 | 1.2 | — | |
| 2.1 | — | 2.2 | |
| 2.2 | 2.1 | 2.3, 2.4, 3.2 | |
| 2.3 | 2.2 | — | |
| 2.4 | 2.2 | — | |
| 3.1 | 1.2 | — | |
| 3.2 | 2.2 | — | |

Docs coverage (spec: "documentation of every new field, record and rule"; the OpenAPI document and the generated MCP tool reference are regenerated with each route or schema change). Each task carries its own docs and regeneration in the same PR:
- 1.1: none (pure module and tests).
- 1.2: `docs/task-store.md` — the block-episode record; regenerate `task-store/openapi.json` and `docs/mcp-tools.md` if a schema is exposed.
- 1.3: `docs/task-store.md`, `docs/task-store-pr-tracking.md` — reason codes, resolvers and the optional `reasonCode` field; regenerate `openapi.json` and `docs/mcp-tools.md`.
- 2.2: `docs/task-store-pr-tracking.md` — CI workflow results, the verdict and the base-red result; regenerate `openapi.json` and `docs/mcp-tools.md`.
- 2.3: `docs/configuration-agent.md` — the new kill-switch env var; `docs/agent-ops.md` — the pass on the shared tick.
- 3.1, 3.2: `docs/task-store.md`, `docs/task-store-pr-tracking.md` — the read routes; regenerate `openapi.json` and `docs/mcp-tools.md`.

Any of these docs that passes the line-count threshold is split in the same task.

Notes: the schema and OpenAPI files are also edited by in-flight quality-recording tasks, so these tasks may need rebases when they land together. No HITL tasks: the `branch protection` keyword hit is a reason-code name, not a human step.

### Breaking Change Safety

All changes are additions (new tables, nullable columns, optional request fields, new routes, an optional constructor callback). No renames, removals or constraints on existing rows. Every task: Safe to deploy standalone: yes. Older plugins and agents keep working because every new request field is optional and episodes exist only for blocks that open after deploy.

Not carried: "`task ci` passes" and "existing suites pass unmodified" (the merge gate enforces them).

### Decision Log

- Shared reason-code table: the TypeScript table is the source and a subset content test (owned by task 1.1) fails when `unblock.md` stops listing any seeded pattern it currently lists (not `ci_needs_human` or `needs-review`, which come from `patch.md` and `learn-dream-tasks.ts`); `unblock.md` stays unchanged and the table is not generated — chosen by Dan.
- Pass timing: settle window 10 minutes, time cap 60 minutes, recency window 3 days, all named constants — cap value left to the planner; 60 matches the spec.
- Episode writes happen after the update commits, best-effort, because an error inside the database transaction would abort it and break the "never fails the update" rule — chosen by Dan.
- One injected `onTransition` callback on the PR and task services; no registry or event bus until a second consumer exists — chosen by Dan.
- The CI results pass runs on the shared PR-state tick with its own kill switch, not as a system cron — system crons are Claude-turn prompts and this is pure API work.
- Priority: every task is `medium`; no per-task or session-wide `high` was requested.
