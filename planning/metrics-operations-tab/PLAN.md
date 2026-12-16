# Plan: metrics-operations-tab

Home repo: app-vitals/shipwright. Spec: SPEC 1 (`PRODUCT-SPEC.md`). 15 tasks, one PR each, serial.

## Pass 1 — 2026-12-12 — specs 1

### Technical design

**Approach.** Nearly every feature edits the same hot files (`metrics/src/dashboard/dashboard-page.ts`, `app.js`, `providers/task-store-provider.ts`, `api.ts`). Tasks are therefore one PR each in the spec's own order, serialised by dependencies, rather than parallel PRs that would conflict.

**Tabs (Feature 1).** The server reads `tab` and `range` from the URL, renders only the active tab, and hides the tab bar when one tab is available. Rendering only the active tab avoids lazy-load and zero-size-chart problems with hidden panels. Date range moves from memory into the URL.

**Removals and corrections (Features 3 and 2).** Delete the tokens, queue and cost-efficiency routes, schemas, query kinds, fixtures and the pricing import together with every consumer (atomic; the page, script and handlers are shared with the public dashboard). Keep PR outcomes and the cron-run statistics read behind it. Clean first review is computed over merged Shipwright-origin PRs with at least one review cycle; the trend series changes with it. Cycle time has one function, ignoring zero and negative durations.

**Operations content (Feature 4).** The summary carries the headline values so the row does not fill in late: merged PRs in range plus a 7-day windowed read, cron-created tasks, share, merge-to-deployed (deploy time added to the task read), waiting count and no-coverage repos. Waiting on a person uses the sessions waiting list.

**CSV exports (Feature 5).** New session-only streaming routes under the metrics API with an export-only field list and a page-at-a-time reader that bypasses the read cache; CSV helper neutralises formula cells. Public surface 404s.

**Defect fixes (Feature 6).** Honour hourly/weekly trend grouping; PR age from GitHub creation time; tiles clickable only with a trend; delete dead files.

**Per-layer test reasoning.** Adopts the spec's Testing Strategy: unit for markup and pure helpers, integration over recorded task-store data for calculations and paging, smoke for route contracts, e2e for tabs, downloads and budgets. No `mock.module()` or global overrides.

### Dependency map

```
[START]
  └─ 1.1 remove token usage, tokens + queue routes
        └─ 1.2 remove cost efficiency + pricing import
              └─ 2.1 clean first review
                    └─ 2.2 relabel / drop nulls / coverage panel
                          ├─ 3.1 tab structure + URL range ── 4.3 clickable tiles + dead files ─┐
                          ├─ 4.1 trend grouping ── 4.2 PR creation time ── 5.1 summary fields ─┤
                          │                                                    │               │
                          │                                                    ├─ 6.1 CSV helper/reader ── 6.2 export routes ─┐
                          │                                                    └─ 5.2 headline row (needs 5.1, 3.1, 4.3)       │
                          │                                                          └─ 5.3 cron columns/bar ── 5.4 speed + waiting ─ 6.3 export buttons (needs 6.2, 5.4)
```

| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| 1.1 | — | 1.2 | |
| 1.2 | 1.1 | 2.1 | |
| 2.1 | 1.2 | 2.2 | |
| 2.2 | 2.1 | 3.1, 4.1, 5.1 | |
| 3.1 | 2.2 | 4.3, 5.2 | |
| 4.1 | 2.2 | 4.2 | |
| 4.2 | 4.1 | 5.1 | |
| 4.3 | 3.1 | 5.2 | |
| 5.1 | 2.2, 4.2 | 5.2, 6.1 | |
| 5.2 | 5.1, 3.1, 4.3 | 5.3 | |
| 5.3 | 5.2 | 5.4 | |
| 5.4 | 5.3 | 6.3 | |
| 6.1 | 5.1 | 6.2 | |
| 6.2 | 6.1 | 6.3 | |
| 6.3 | 6.2, 5.4 | — | |

All task ids are prefixed `metrics-operations-tab-`. No `@released`/`@deployed` edges are used. 6.1 can run alongside the 5.2–5.4 chain in principle but touches the same client file as 5.1, so it follows 5.1.

### Breaking change safety

- Removed routes (tokens, queue, cost-efficiency) and removed/renamed summary and trends fields have their only consumers (the dashboard page, script, public dashboard and the demo page) updated in the same PR (1.1, 1.2, 2.1, 2.2): atomic. Safe to deploy standalone: yes for every task.
- Additive: new summary fields (5.1), export routes (6.x), tab list option (3.1), PR creation-time field (4.2, with fallback).
- Spec carry-through: every Success Criteria statement is forced by an acceptance criterion in the task named in its row above; Priorities & Sequence is enforced by the dependency edges. Not carried: "`task ci` and the dashboard e2e suite pass" (the repo merge gate already enforces it).

### Decision Log

- Waiting on a person: defaulted to the sessions waiting list, as the spec states. Verified in `task-store/src/session-service.ts` that tasks with no session never create a Session row, so sessionless waiting tasks are not counted. Confirmed with the requester; tooltip and docs state the session-scoped limit. No task-store change. Recorded for 5.1: the summary's `waitingOnPersonCount` sums `waitingTasks` over `GET /sessions?state=waiting` (account-scoped); it is session-scoped by design, so sessionless waiting tasks are not counted. It is null on the public (repo-scoped) surface, as is the cron figure, because neither read can be narrowed to a repo.
- Simplify Fixes unit: totals everywhere (spec default).
- Tiles with no trend: not clickable (spec default).
- Split: one PR per feature part, serial dependencies, no bundles — confirmed with the requester.
