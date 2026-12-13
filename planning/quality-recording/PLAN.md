# Plan: quality-recording

Home repo: `app-vitals/shipwright` (sole target). Spec: `PRODUCT-SPEC.md` (spec 1).

## Pass 1 — 2026-12-12 — specs 1

### Technical design

**Approach.** Recording only, additive. Task store gets new nullable columns and tables (one migration per feature, each with a migration integration test). The agent's `reconcilePrState` becomes the single observer of merges and closes. The plugin's commands gain small steps backed by two new scripts.

**Business logic (task-store).**
- F1: `commitsAtOpen`, `commitsAtMerge` on `PullRequest`; pure `commitsAfterOpen(open, merge)` (null if either null, else max(0, merge-open)); PATCH allowlist extended; writes only when a value was actually supplied.
- F2: new `ReviewerOutcome` and `ReviewFinding` models, written in one transaction keyed by pass (PR record + reviewed commit); existing findings ledger untouched; routes kept off the MCP allowlist.
- F3: pure verdict module called from `PullRequestService.update` on the merged/closed transition and when the count at merge arrives while the outcome is blank. Perfect, missed and closed-without-merge are final; blank is provisional. Only `origin=shipwright`.
- F4: three nullable stamp columns on `PlanDocument`, first write wins, accepted on both the document route and the plan write (both layers: route body schema and document registration).
- F5: one-spec plans default the task→spec link inside the plan transaction; autonomous spec registration sends `originTaskId`; close-out ordering verified.

**Agent.** `agent/src/coding/pr-state-reconciler.ts` fetches GitHub's commit total when it heals an open record, and adds a bounded, paged second pass over recently merged records with a null count at merge (agent-merged PRs never appear in the open-record scan).

**Plugin.** dev-task/unblock record the count at open right after PR creation; review.md writes the pass payload (built by a new script) after verification and before completing; prd/plan-session send a stamp (new script).

**Testing.** Per spec: unit for the pure rules and scripts, integration (real DB) for persistence, idempotency and migrations, smoke for route contracts, content tests for command wording. No module mocks, injected clock, recorded fixtures.

### Tasks

| ID | Title | Layer | Deps | Hours | Cx | Model | Priority |
|----|-------|-------|------|-------|----|-------|----------|
| quality-recording-1.1 | feat: store commit counts at open and merge on PR records | Database | — | 5 | 4 | sonnet | high |
| quality-recording-1.2 | feat: record commit count at merge in the PR-state check | Background | 1.1 | 4 | 3 | sonnet | high |
| quality-recording-1.3 | feat: record commit count at PR open in dev-task and unblock | CLI | 1.1 | 2 | 2 | haiku | high |
| quality-recording-2.1 | feat: add reviewer-outcome and finding tables with an idempotent pass write | Database | — | 8 | 5 | opus | high |
| quality-recording-2.2 | feat: add review payload builder and the review write step | CLI | 2.1 | 6 | 4 | sonnet | high |
| quality-recording-3.1 | feat: compute and store the PR quality verdict | Database | 1.1 | 7 | 4 | sonnet | high |
| quality-recording-4.1 | feat: accept and store the plan and spec stamp, first write wins | Database | — | 4 | 3 | sonnet | medium |
| quality-recording-4.2 | feat: add the stamp script and send it from prd and plan-session | CLI | 4.1 | 3 | 3 | sonnet | medium |
| quality-recording-5.1 | feat: default the task-to-spec link on one-spec plans and verify close-out ordering | Background | — | 4 | 3 | sonnet | medium |
| quality-recording-5.2 | feat: send the originating task from the autonomous spec registration | CLI | 5.1, 4.2 | 2 | 2 | haiku | medium |
| quality-recording-5.3 | docs: document the trace-link rules in the task-store docs | Shared | 5.1 | 1 | 1 | haiku | medium |

### Dependency Map

```
[START]
  ├─ 1.1 ─┬─ 1.2
  │       ├─ 1.3
  │       └─ 3.1
  ├─ 2.1 ── 2.2
  ├─ 4.1 ── 4.2 ──┐
  └─ 5.1 ─┬─ 5.3  │
          └─ 5.2 ─┘ (needs 5.1 and 4.2)
```

Docs coverage (spec: "documentation of every new field, record and rule"; OpenAPI document and generated MCP tool reference regenerated with each route or schema change). Each task-store task carries its own docs and regeneration in the same PR:
- 1.1: `docs/task-store-pr-tracking.md` — the two commit-count fields; regenerate `task-store/openapi.json` and `docs/mcp-tools.md`.
- 2.1: `docs/task-store.md`, `docs/task-store-pr-tracking.md` — the reviewer-outcome and finding records; regenerate `openapi.json` and `docs/mcp-tools.md`.
- 3.1: `docs/task-store-pr-tracking.md` — the verdict and its rule; regenerate `openapi.json` and `docs/mcp-tools.md`.
- 4.1: `docs/task-store.md`, `docs/mcp-tools.md` — the stamp fields and first-write-wins rule; regenerate `openapi.json` and `docs/mcp-tools.md`.
- 5.3: `docs/task-store.md` — the trace-link rules.

Any of these docs that passes the line-count threshold is split in the same task.

Notes: 5.2 depends on 4.2 only because both edit `plan-session.md`. Task-store tasks all touch `schema.prisma` and `openapi.json` and may need rebases when they land together. No HITL tasks.

### Breaking Change Safety

All changes are additions (nullable columns, new tables, optional request fields). No renames, removals or constraints on existing rows. Every task: Safe to deploy standalone: yes. Old plugins keep working because every new request field is optional.

Not carried: "`task ci` passes" and "existing suites pass unmodified" (the merge gate enforces them).

### Decision Log

- Slicing: one task per feature on the store side, agent and plugin work as follow-ups — chosen by Dave.
- Review part of the verdict: reviewed by Shipwright = `reviewCycles > 0` / reviewed record present; patch cycle = `patchCycles > 0`. Defaulted from the existing counters named in the spec.
- Priority: follows the spec. Features 1-3 are High ("the priority"; lost weeks are unrecoverable history), so 1.1-1.3, 2.1-2.2 and 3.1 are high. Features 4 and 5 are Medium, so 4.1-4.2 and 5.1-5.3 are medium.
- Docs: absorbed into the feature task that adds the field or rule (1.1, 2.1, 3.1, 4.1, 5.3) rather than a separate docs task, so each PR leaves docs and generated references in sync.

## Pass 2 — 2026-12-12 — specs 2

### Technical design

**Approach.** Recording and read-time derivation only, additive, and spec 1's stored verdict is not touched. Friction counts are written by a new bounded pass on the agent's PR-state tick, shaped like `backfillMergeCounts`. The defect-source link is a task field plus a count on the PR read. Four outcome fields are derived in one pure module and returned beside `commitsAfterOpen` on PR reads.

**Business logic (task-store).**
- F1: `humanReviewComments`, `humanChangeRequests`, `approvalsDismissed` and a recorded-at time on `PullRequest`, all nullable; a PR that was never reviewed stores 0 and a failed fetch stores null. The PR PATCH allowlist accepts them.
- F1, excluding Shipwright's own activity: a comment is excluded when its GitHub id is in the PR's recorded `ReviewFinding.commentId` set; a review is excluded when its GitHub id equals a recorded `githubReviewId`. Bot and app accounts are always excluded. An optional env var of agent logins (compared with `canonicalLogin`) is the fallback for reviews posted before this ships. The review pass is written before the review is posted, so the review id does not exist yet at that write; it is sent in a small second write after the post (the id is in the posted review's URL), and the existing write-before-completing order is unchanged.
- F2: nullable `causedByPr` (`org/repo#number`) on `Task`, validated on create and update, first write wins; `linkedDefects` counts non-cancelled tasks naming the PR and never counts a task for its own PR.
- F3: a pure module returns `mainGreen`, `held`, `strictPerfect` and `coverageLinesDelta` from stored fields and an injected clock. `held` is null until 30 days after merge (named constant). `coverageLinesDelta` is computed only on the single-PR read; list reads return null for it and the docs say so. Spec 1's `verdictOutcome` and `parts` are read, never written.

**Agent.** `agent/src/coding/pr-state-reconciler.ts` gains a bounded, paged pass over recently merged PRs with no friction time, with its own kill switch and optional agent-login env var documented in `docs/configuration-agent.md`. Not a system cron.

**Plugin.** `review.md` sends the posted review id after the review is submitted, parsed from the review URL by a small script.

**Testing.** Per spec: unit for the pure rules, integration (real database, recorded GitHub fixtures, injected clock) for persistence and the agent pass, smoke for route contracts, content tests for the review wording.

### Tasks

| ID | Title | Layer | Deps | Hours | Cx | Model | Priority |
|----|-------|-------|------|-------|----|-------|----------|
| quality-recording-6.1 | feat: store the posted GitHub review id on review passes | Database | — | 4 | 3 | sonnet | medium |
| quality-recording-6.2 | feat: send the posted review id after the review is submitted | CLI | 6.1 | 2 | 2 | haiku | medium |
| quality-recording-6.3 | feat: add human-friction columns on PR records | Database | — | 5 | 3 | sonnet | medium |
| quality-recording-6.4 | feat: record human review friction from the PR-state check | Background | 6.1, 6.3 | 7 | 4 | sonnet | medium |
| quality-recording-7.1 | feat: add defect-source link on tasks and linked-defect count | Database | — | 6 | 4 | sonnet | medium |
| quality-recording-8.1 | feat: add pure outcome-field derivations | Shared | — | 3 | 3 | sonnet | medium |
| quality-recording-8.2 | feat: return outcome fields on PR reads | API | 8.1, 6.3, 7.1, pipeline-friction-2.2 | 6 | 4 | sonnet | medium |

### Dependency Map

```
[OTHER SESSION]
  └─ pipeline-friction-2.2: store CI workflow results and base-red on PR records

[START]
  ├─ 6.1 ──┬─ 6.2
  │        └─┐
  ├─ 6.3 ────┴─ 6.4
  ├─ 7.1 ─────────────┐
  ├─ 8.1 ─────────────┤
  └─ 6.3, 7.1, 8.1, pipeline-friction-2.2 ── 8.2
```

| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| 6.1 | — | 6.2, 6.4 | |
| 6.2 | 6.1 | — | |
| 6.3 | — | 6.4, 8.2 | |
| 6.4 | 6.1, 6.3 | — | |
| 7.1 | — | 8.2 | |
| 8.1 | — | 8.2 | |
| 8.2 | 8.1, 6.3, 7.1, pipeline-friction-2.2 | — | |

Docs coverage (spec: "documentation of every new field and rule"; the OpenAPI document and the generated MCP tool reference are regenerated with each route or schema change). Each task carries its own docs and regeneration in the same PR:
- 6.1: `docs/task-store-pr-tracking.md` — the review id on review passes; regenerate `openapi.json` and `docs/mcp-tools.md`.
- 6.2: none beyond the review command wording.
- 6.3: `docs/task-store-pr-tracking.md` — the friction fields; regenerate `openapi.json` and `docs/mcp-tools.md`.
- 6.4: `docs/configuration-agent.md` — the kill switch and agent-login env var; `docs/agent-ops.md` — the pass.
- 7.1: `docs/task-store.md`, `docs/task-store-pr-tracking.md` — the defect link and `linkedDefects`; regenerate `openapi.json` and `docs/mcp-tools.md`.
- 8.1: none (pure module).
- 8.2: `docs/task-store-pr-tracking.md` — the four derived fields, their rules and the list-read limit on `coverageLinesDelta`; regenerate `openapi.json` and `docs/mcp-tools.md`.

Any of these docs that passes the line-count threshold is split in the same task.

Notes: the schema and OpenAPI files are shared with in-flight tasks, so these tasks may need rebases when they land together. `pipeline-friction-2.2` is a plain edge (it stores the base-red column that `mainGreen` reads). No HITL tasks.

### Breaking Change Safety

All changes are additions (nullable columns, optional request fields, a derived read field). No renames, removals or constraints on existing rows. Every task: Safe to deploy standalone: yes. Older plugins keep working because every new request field is optional.

Not carried: "Spec 1's stored verdict and its tests are unchanged, and `task ci` passes" (the merge gate enforces it, and this plan never edits the verdict code).

### Decision Log

- Spec 1's verdict is not reopened: the new facts are separate fields and derived reads — chosen by Dan.
- `coverageLinesDelta` is computed on the single-PR read only; list reads return null — chosen by Dan.
- Shipwright's own review activity is excluded by recorded GitHub ids (comment ids already stored, review id newly stored), with an optional agent-login env var as the fallback for earlier reviews — chosen by Dan.
- `held` period is a named constant of 30 days.
- Priority: every task is `medium`; no per-task or session-wide `high` was requested.
