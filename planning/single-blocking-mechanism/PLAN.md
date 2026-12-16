# Plan: single-blocking-mechanism

**Home repo / targets**: `app-vitals/shipwright`
**Spec**: none (requested verbally by Dan; design agreed in Slack)

## Pass 1 — 2026-12-12 — no spec file

### Approach

The required-dispatch gate's enforce mode (review-dispatch-gate 3.3–4.3) added a second way to hold a PR: `PullRequest.gateHold`, plus `gateMissCount` on `PullRequest` and `Task`. Remove it. Tasks and PRs have exactly one blocking mechanism: task `status: blocked` / PR `blocked: true`, each with a reason, cleared through `/unblock`. `hitl` is a separate concept and stays. Gate outcome *recording* (events, adherence report) is measurement and stays.

### Design

**Task-store (`task-store/src/gate.ts`, `task-service.ts`, `pull-request-service.ts`, routes, openapi)**
- The consecutive-miss count is derived from existing gate events (trailing `miss` events since the last `pass`), not a column. `computeGateTransition` takes that count.
- First miss: `review` withdraws the review (`reviewState` → pending, existing state). `dev-task` sets the task's PR record `blocked: true`, `blockedReason: "gate: dev-task missing <types>"`, `blockedAt`; the loop still queues its retry prompt (the retry dispatches via the task, not the PR block).
- Second consecutive miss: task `status: blocked` with `blockedReason`, PR `blocked: true` (as today's block action).
- `pass` clears a PR block only when `blockedReason` starts with `gate:`, so it never clears a human or skip-count block.
- `gateHold` and `gateMissCount` are no longer read or written.

**Loop (`agent/src/coding/`)**: remove `isPrRecordGateHeld` and the `gateHold` field on the PR record type; `check-review` / `check-merge` already skip `blocked` PR records, so no replacement filter. Update `dispatch-gate-reaction.ts` to match.

**DB**: drop `PullRequest.gateHold`, `PullRequest.gateMissCount`, `Task.gateMissCount` in a final migration, after nothing reads or writes them.

**Docs / guardrail**: write the one-mechanism rule into `plugins/shipwright/CLAUDE.md` and `docs/task-store.md`; add a reviewer check; remove gate-hold text from `unblock.md`.

**Accepted risk (confirmed with Dan)**: none beyond the above — the PR block replaces the hold, so there is no review/merge gap.

### Per-layer tests

| Task area | Layer |
|---|---|
| Miss-count derivation, transition table | unit (pure) |
| Gate routes apply block / clear / withdraw | integration (real DB) |
| check-review / check-merge skip blocked PRs | unit |
| Column drop | migration integration test |
| Docs + reviewer rule | content test |

### Breaking Change Safety

Add → migrate → remove: 1.1 and 1.2 stop all reads and writes of the columns, 1.3 drops them. A column removal with live readers is not deployed standalone, hence 1.3 depends on both. Consumers found by grep: `task-store/src/{gate,task-service,pull-request-service,openapi-schemas}.ts`, `routes/{tasks,prs}.ts`, `agent/src/coding/{check-merge,check-review,check-helpers,dispatch-gate-reaction}.ts`, `unblock.md`, `docs/{task-store,configuration-agent,agent-key-files}.md`, and tests. 1.1 is safe standalone (the columns simply go unused). 1.2 depends on 1.1: until 1.1 lands, `pull-request-service.ts` still writes `gateHold`, so removing the loop filter first would open a review/merge gap for held PRs. The default dependency gate resolves on `merged`, but old task-store pods on the old Prisma client would query dropped columns, so 1.3's edges on 1.1 and 1.2 must resolve on those tasks being deployed (the per-edge `@deployed` gate), not merely merged, before the column-drop migration runs.

### Tasks

| ID | Title | Deps | Layer | Cx | Model |
|---|---|---|---|---|---|
| single-blocking-mechanism-1.1 | refactor: gate misses use regular blocked state and event-derived count | — | API | 4 | sonnet |
| single-blocking-mechanism-1.2 | refactor: remove gateHold filtering from the loop | 1.1 | Background | 3 | sonnet |
| single-blocking-mechanism-1.3 | chore: drop gateHold and gateMissCount columns | single-blocking-mechanism-1.1@deployed, single-blocking-mechanism-1.2@deployed | Database | 3 | sonnet |
| single-blocking-mechanism-1.4 | docs: document the single blocking mechanism rule | 1.1, 1.2 | CLI | 2 | haiku |

### Dependency Map

```
[START]
  └─ 1.1 gate misses use regular blocked state (no deps)
        └─ 1.2 remove gateHold filtering in loop (needs 1.1)
              ├─ 1.3 drop columns (needs 1.1@deployed, 1.2@deployed)
              └─ 1.4 docs + reviewer rule (needs 1.1, 1.2)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| 1.1 | — | 1.2, 1.3, 1.4 | |
| 1.2 | 1.1 | 1.3, 1.4 | |
| 1.3 | 1.1@deployed, 1.2@deployed | — | |
| 1.4 | 1.1, 1.2 | — | |
