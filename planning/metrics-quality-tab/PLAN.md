# Plan: metrics-quality-tab

Spec: `planning/metrics-quality-tab/PRODUCT-SPEC.md` (spec 1). Home and only repo: `app-vitals/shipwright`.

## Pass 1 — 2026-12-14 — specs 1

### Approach

A tab-aware shell lands first (setting, tab list, render-by-tab, tab-aware `app.js`, chart value) with the tab off by default. The quality sections then move off Operations, and each new section is its own metrics route (provider read, recorded double, schema) plus a card or table. Four new summaries (edited-after-planning, verification checks, review passes, adherence) are standalone tasks that sections pick up when they exist, so no section waits on them for its other numbers. Everything is in this repository, so all dependency edges are plain; no `@released` gates are used and no task needs a person.

### Technical design by layer

- **Business logic (metrics):** rate helpers (pass/(pass+miss), unknown separate), weekly bucketing (merged by merge time, closed-without-merge by verdict evaluation time), task-to-PR verdict join for the plan section. A number with no source or no denominator is `null` and renders as not available, never zero.
- **Views/UX:** `dashboard-page.ts` renders only the active tab's content; `app.js` loads per tab and per section so one failure never blanks the tab. Public dashboard gets the same setting through its own app factory and never shows a tab bar.
- **APIs:** new Quality routes in `metrics/src/api.ts` behind one guard that 404s when the switch is off; new task-store routes (three summaries, paged findings list, `strictPerfect` projection) and one admin route (adherence summary), all documented in their OpenAPI descriptions and kept off the MCP allowlist.
- **DB:** no schema or migration changes. Recording is untouched.
- **Tests:** per the spec's Testing Strategy: smoke for route contracts and the switch, integration for aggregation and for summaries against a real database, unit for helpers and markup, e2e for navigation and budgets. No module mocks or global overrides; injected clock and recorded clients; fixtures use made-up names.

### Breaking Change Safety

No renames or removals of consumed interfaces. The one behaviour removal (quality sections leaving Operations, task 2.1) is a display change; the Operations page-load tests are updated in the same task. Additions elsewhere are safe. The existing detailed adherence route and its response are unchanged (task 4.4 guards this). Safe to deploy standalone: yes for every task; the tab is off by default.

### Task table and Dependency Map

| Task | Depends on | Layer | Complexity/model | Hours | Title |
|---|---|---|---|---|---|
| metrics-quality-tab-1.1 | — | Shared | 2/haiku | 2h | feat(chart): add metrics.qualityTab.enabled chart value |
| metrics-quality-tab-1.2 | — | Frontend | 4/sonnet | 6h | feat(metrics): add the Quality tab switch, tab bar and tab-aware page |
| metrics-quality-tab-2.1 | 1.2 | Frontend | 4/sonnet | 5h | refactor(metrics): move quality sections from Operations to the Quality tab |
| metrics-quality-tab-3.1 | — | Shared | 1/haiku | 1h | chore(task-store): regenerate task-store types with verdict fields |
| metrics-quality-tab-3.2 | — | API | 3/sonnet | 3h | feat(task-store): expose strictPerfect in the PR list projection |
| metrics-quality-tab-3.3 | 1.2, 3.1, 3.2 | API | 4/sonnet | 6h | feat(metrics): add the perfect-PR route with parts and weekly trend |
| metrics-quality-tab-3.4 | 3.3, 2.1 | Frontend | 3/sonnet | 4h | feat(metrics): render the perfect-PR section and weekly trend |
| metrics-quality-tab-4.1 | — | API | 3/sonnet | 4h | feat(task-store): add the edited-after-planning summary route |
| metrics-quality-tab-4.2 | — | API | 3/sonnet | 4h | feat(task-store): add the verification-check summary route |
| metrics-quality-tab-4.3 | — | API | 4/sonnet | 5h | feat(task-store): add the review-pass summary route |
| metrics-quality-tab-4.4 | — | Background | 5/opus | 8h | refactor(admin): add account filter and bulk enrichment to adherence |
| metrics-quality-tab-4.5 | 4.4 | API | 4/sonnet | 5h | feat(admin): add the summarised account-scoped adherence route |
| metrics-quality-tab-5.1 | 1.2, 3.1 | API | 4/sonnet | 6h | feat(metrics): add the stage-by-stage route from existing lists |
| metrics-quality-tab-5.2 | 5.1, 2.1 | Frontend | 3/sonnet | 4h | feat(metrics): render the six stage cards |
| metrics-quality-tab-5.3 | 5.1, 5.2, 4.1 | API | 2/haiku | 2h | feat(metrics): add edited-after-planning to the plan-session card |
| metrics-quality-tab-5.4 | 5.1, 5.2, 4.2 | API | 2/haiku | 2h | feat(metrics): add verification checks run and passed to the dev-task card |
| metrics-quality-tab-5.5 | 5.1, 5.2, 4.3 | API | 2/haiku | 2h | feat(metrics): add findings per review to the review card |
| metrics-quality-tab-5.6 | 1.2, 4.3 | API | 3/sonnet | 4h | feat(metrics): add the reviewers route |
| metrics-quality-tab-5.7 | 5.6, 2.1 | Frontend | 3/sonnet | 3h | feat(metrics): render the reviewers table |
| metrics-quality-tab-5.8 | 1.2, 4.5 | API | 3/sonnet | 4h | feat(metrics): add the adherence passthrough route and admin client call |
| metrics-quality-tab-5.9 | 5.8, 2.1 | Frontend | 3/sonnet | 4h | feat(metrics): render the adherence section |
| metrics-quality-tab-5.10 | 1.2, 3.1 | API | 4/sonnet | 6h | feat(metrics): add the back-to-the-plan route |
| metrics-quality-tab-5.11 | 5.10, 2.1 | Frontend | 3/sonnet | 4h | feat(metrics): render the back-to-the-plan tables |
| metrics-quality-tab-5.12 | 5.10, 5.11, 4.1 | API | 2/haiku | 2h | feat(metrics): add the edited-after-planning share to the plans table |
| metrics-quality-tab-6.1 | 3.4, 1.2 | API | 4/sonnet | 6h | feat(metrics): add the Quality export group and perfect-PR CSV |
| metrics-quality-tab-6.2 | 5.9, 6.1 | API | 3/sonnet | 3h | feat(metrics): add the adherence CSV export |
| metrics-quality-tab-6.3 | — | API | 3/sonnet | 4h | feat(task-store): add a paged review findings list route |
| metrics-quality-tab-6.4 | 5.7, 6.1, 6.3 | API | 3/sonnet | 4h | feat(metrics): add the reviewers findings CSV export |
| metrics-quality-tab-6.5 | 5.11, 6.1 | API | 3/sonnet | 3h | feat(metrics): add the back-to-the-plan CSV export |
| metrics-quality-tab-7.1 | 3.4, 5.2, 5.7, 5.9, 5.11 | Frontend | 3/sonnet | 3h | test(metrics): add the Quality tab page-load budget and navigation e2e |
```
[START]
  ├─ 1.1 chart value            ├─ 1.2 tab shell ── 2.1 move sections
  ├─ 3.1 regen types ── 3.2 strictPerfect ──┐
  │        1.2 + 3.1 + 3.2 ── 3.3 perfect-PR route ── 3.4 section (needs 2.1) ── 6.1 export
  ├─ 4.1 edited summary   ├─ 4.2 checks summary   ├─ 4.3 review-pass summary
  ├─ 4.4 adherence bulk ── 4.5 adherence route
  ├─ 5.1 stage route (1.2, 3.1) ── 5.2 cards (2.1) ── 5.3 (4.1) / 5.4 (4.2) / 5.5 (4.3)
  ├─ 5.6 reviewers route (4.3) ── 5.7 table ── 6.4 export (6.1, 6.3)
  ├─ 5.8 adherence passthrough (4.5) ── 5.9 section ── 6.2 export
  ├─ 5.10 plan route ── 5.11 tables ── 5.12 edited share (4.1), 6.5 export
  ├─ 6.3 findings list (task-store)
  └─ 7.1 budget + navigation e2e (3.4, 5.2, 5.7, 5.9, 5.11)
```

Same-branch exclusivity is not relevant: every task has its own branch (one PR per task, no bundles).

### HITL scan

HITL scan: no tasks require human steps. The chart tasks are code and chart tests an agent can run; no CI secrets or `.claude/**` files are touched.

### Not carried

- "`task ci`, the chart checks and the dashboard browser tests pass": enforced by the repo's merge gate on every PR.
- "An operator upgrading a deployment with the public dashboard on must enable the switch": a per-deployment operator action; task 1.1 documents it in the chart README, no task performs it (spec marks enabling out of scope).
- Reviewer "ran when configured": the adherence summary in this plan does not carry it, so the column ships as not available (task 5.7); no task adds it.

### Decision Log

- Slicing: one PR per task, no bundles (confirmed by Dave).
- Stricter 30-day outcome: make `strictPerfect` projectable in the PR list (task 3.2) rather than re-deriving it in metrics (confirmed by Dave).
- Release markers: trend ships with an empty optional `releases[]`; no first-seen task, because the run's plugin version is not read anywhere in `admin/src` and the run model lives in the external platform package (confirmed by Dave).
- Plain dependency edges everywhere; single repo, so no `@released` verification was needed.
- Priority is `medium` on every task; none was requested higher.
