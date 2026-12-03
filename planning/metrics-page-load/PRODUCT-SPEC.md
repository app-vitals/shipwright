<!-- shipwright: session=metrics-page-load repos=app-vitals/shipwright spec=0001 -->
# Metrics Page Load — Product Specification

**Date**: 2026-12-02
**Session**: metrics-page-load
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

The metrics dashboard (`/dashboard`) is the only slow page in the admin surface, and at long date ranges it takes the metrics service down. This spec makes every range load within a fixed time budget and stops dashboard use from restarting the metrics pod. It does so without changing how any number on the page is computed: the work is in how much data is downloaded, how often, and when each section loads.

## Problem Statement

Measured on a production deployment on 2026-12-02 from a signed-in browser:

| Range | Time until all data is on screen |
|-------|----------------------------------|
| 1D | 3.2s |
| 7D | 17.4s |
| 30D | never completes: one call timed out at 60s and the metrics pod was restarted |
| 90D | not measured, because 30D already restarts the pod |

The metrics pod was killed by its liveness probe 170 times in 14 days (up to 45 times in one day). Every other admin page loaded in about one second or less.

Causes, each confirmed in code:

1. Every `/metrics/*` call re-downloads every task and pull-request record in the window from the task store, as full records, 200 per page. A task row is about 3 KB and a PR row about 2 KB, so a 30-day window is roughly 17 MB over 37 pages and a 90-day window roughly 34 MB over 76 pages, per uncached read.
2. The read cache lasts 5 seconds while the dashboard issues its eight calls one after another, so later calls usually download the window again. Several reads skip the cache entirely.
3. The chart's default limits for the metrics pod are 250m CPU and 256Mi, with a liveness probe timeout of 3 seconds. While a large response is parsed and aggregated, `/health` stops answering and the container is killed.
4. The page repeats the whole chain every 60 seconds, including in a background tab.

## Users & Context

- **Operators and engineering leads** who open the metrics dashboard to read delivery numbers, usually at 7D or 30D. They need the page to load and to stay loaded.
- **Visitors to the public read-only dashboard**, which shares the same service, provider code and page script. Everything here applies to it too.
- **Whoever runs the deployment**, who today sees unexplained metrics pod restarts.

---

## Features

### Feature 1: Metrics pod survives heavy requests

**Priority**: High
**Description**: Give the metrics pod enough headroom, and a liveness probe tolerant enough, that a slow request does not get the container killed. This is the safety net; later features remove the heavy requests themselves.

**User Stories**:
- As an operator, I want the metrics service to stay up while someone views a long date range so that the dashboard and its API do not disappear for a minute at a time.

**Requirements**:
- Raise the chart's default metrics resources to requests `100m` CPU / `128Mi` and limits `1000m` CPU / `512Mi`.
- Make the metrics liveness and readiness probe timings configurable through chart values (`metrics.livenessProbe`, `metrics.readinessProbe`: `initialDelaySeconds`, `periodSeconds`, `timeoutSeconds`, `failureThreshold`), with the path and port still set by the template.
- New defaults: liveness `timeoutSeconds: 5`, `periodSeconds: 15`, `failureThreshold: 6`; readiness `timeoutSeconds: 5`, `periodSeconds: 10`, `failureThreshold: 3`.
- Add the new values keys to the chart's values schema and document them in the Kubernetes deployment docs.

**Acceptance Criteria**:
- [ ] Rendering the chart with default values produces a metrics container with limits `cpu: 1000m`, `memory: 512Mi` and requests `cpu: 100m`, `memory: 128Mi`, asserted by a helm unit test.
- [ ] Rendering with default values produces a liveness probe with `timeoutSeconds: 5` and `failureThreshold: 6`, asserted by a helm unit test.
- [ ] Setting `metrics.livenessProbe.timeoutSeconds: 9` in values renders `timeoutSeconds: 9` while path and port are unchanged, asserted by a helm unit test.
- [ ] `task helm:check` passes.

**Technical Considerations**: The template already reads `metrics.resources`; probes are hard-coded today. The existing helm test asserts resources only through an override and has no assertion on defaults or probe timings. Check the preview values example and its test for metrics overrides that would mask the new defaults.

**Source Map**:
- `app-vitals/shipwright`: `charts/shipwright/values.yaml` — new resource defaults and probe values
- `app-vitals/shipwright`: `charts/shipwright/templates/metrics-deployment.yaml` — probes read from values
- `app-vitals/shipwright`: `charts/shipwright/values.schema.json` — schema for the new keys
- `app-vitals/shipwright`: `charts/shipwright/tests/metrics_workload_test.yaml` — default and override assertions
- `app-vitals/shipwright`: `charts/shipwright/examples/values-preview.yaml` — check for overrides
- `app-vitals/shipwright`: `docs/deploy-kubernetes.md` — document the values

**Testing Strategy**: Layer: helm unit test — the contract is the rendered manifest.

---

### Feature 2: Refresh that never overlaps and pauses in the background

**Priority**: High
**Description**: The dashboard must never have two loads running at once, must never show an older response over a newer one, and must stop polling while the tab is hidden.

**User Stories**:
- As a dashboard user, I want switching range mid-load to show the range I picked, not whichever response arrived last.
- As an operator, I want a forgotten background tab to stop hitting the metrics service.

**Requirements**:
- Each load carries a generation number. Starting a new load (range change, auto-refresh tick, tab becoming visible) supersedes the previous one: its in-flight requests are aborted and any response from an older generation is discarded without rendering.
- Auto-refresh stays at 60 seconds on every range. A tick is skipped while a load is in flight.
- While `document.visibilityState` is `hidden`, the refresh timer and countdown are stopped. When the tab becomes visible again, one fresh load starts immediately and the timer resumes.
- The load, supersede and visibility logic is extracted into DOM-free functions with injected `fetch`, timer and visibility inputs, so it can be unit tested.

**Acceptance Criteria**:
- [ ] A unit test starts load A, then load B before A resolves, resolves A after B, and asserts only B's data is passed to the render callback and A's requests received an abort signal.
- [ ] A unit test asserts that a refresh tick arriving while a load is in flight starts no new requests.
- [ ] A unit test asserts no requests are issued while visibility is `hidden`, and exactly one load starts on the transition to `visible`.
- [ ] An end-to-end test clicks 7D then 30D in quick succession and asserts the active range button and the rendered range label both read 30D after the page settles.

**Technical Considerations**: The refresh timer is already re-armed only after a load completes, so consecutive auto-refreshes do not overlap today. The real overlap is a range click during a load, and the stale-render case is currently unguarded. The page script is plain JavaScript excluded from the coverage gate; extracted helpers follow the existing `fetchSequential` pattern (pure, injectable).

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — `refresh`, `scheduleRefresh`, range picker, countdown
- `app-vitals/shipwright`: `metrics/src/dashboard/app.unit.test.js` — unit coverage for the extracted helpers
- `app-vitals/shipwright`: `metrics/e2e/dashboard.e2e.ts` — range-switch end-to-end test

**Testing Strategy**: Layer: unit — pure logic with injected fetch, timer and visibility; one end-to-end test for the range-switch behavior in a real browser.

---

### Feature 3: One window download per page load

**Priority**: High
**Description**: All calls made for one page load share a single download of the window's tasks and a single download of its pull requests, and the page issues its above-the-fold calls together instead of one after another.

**User Stories**:
- As a dashboard user, I want the 7D view to cost one download, not eight, so that it loads in a few seconds.

**Requirements**:
- The provider's read cache TTL becomes configurable through `SHIPWRIGHT_METRICS_CACHE_TTL_MS`, default `60000`. `0` disables retention after resolution (in-flight sharing still applies).
- The cache is bounded: at most 16 entries, expired entries are swept on every write, and the least recently used entry is evicted when the bound is reached. An in-flight entry is never evicted.
- Every task-store read in the provider goes through the cache with a key that includes the query shape, window and repo scope. This covers the reads that bypass it today: merged PRs by repo, system-cron reads, the zero-PR warning read, and PR outcomes.
- A read that is a strict subset of an already-cached window read (same window start, same repo scope, narrower filter) is derived from the cached rows instead of issuing a new request. A read with a different window or query shape gets its own cache key.
- The dashboard issues the calls for above-the-fold sections concurrently, after the shared cache is in place. Per-call error handling is unchanged: summary and trends failures surface as errors; the other sections fall back to empty.
- Response metadata continues to report when the data was generated, so a cached response is visibly up to 60 seconds old.

**Acceptance Criteria**:
- [ ] An integration test using a call-counting task-store double runs every metric kind the dashboard requests for one window and asserts exactly one task list read and one PR list read for that window.
- [ ] A unit test with an injected clock asserts a value is reused within the TTL and refetched after it.
- [ ] A unit test asserts the cache never holds more than 16 entries, sweeps expired entries on write, and does not evict an in-flight entry.
- [ ] A unit test asserts that with `SHIPWRIGHT_METRICS_CACHE_TTL_MS=0` two sequential reads issue two fetches while two concurrent reads issue one.
- [ ] A smoke test boots the app with `SHIPWRIGHT_METRICS_CACHE_TTL_MS` set and asserts the provider was constructed with that value; an invalid value fails startup with a clear message.
- [ ] `task check-config-docs` passes with the new variable documented.

**Technical Considerations**: Sequential fetching was introduced deliberately to reduce concurrent database connection pressure on the task store when the page fanned out five uncached requests. Concurrent calls are safe only once they share one in-flight download, so the cache work must land before the page is switched to concurrent calls. Preset and custom windows resolve to calendar-day bounds in the dashboard timezone, so calls seconds apart produce identical cache keys. The cache is per provider instance; the public dashboard has its own instance and scope. Token statistics come from a different upstream and are not covered by this cache. Before deriving a subset read from cached rows, confirm the cached read's server filter makes it a superset.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/lib/coalescing-cache.ts` — bound, sweep, eviction
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts` — route every read through the cache
- `app-vitals/shipwright`: `metrics/src/server.ts` — pass the configured TTL
- `app-vitals/shipwright`: `metrics/src/lib/env.ts` — new variable
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — concurrent above-the-fold calls
- `app-vitals/shipwright`: `docs/metrics.md` — cache behavior
- `app-vitals/shipwright`: `docs/configuration.md` — new variable

**Testing Strategy**: Layer: integration — the guarantee is "one upstream read per window across all kinds", proven with a call-counting recorded double; unit for cache mechanics; smoke for config wiring.

---

### Feature 4: Slim rows from the task store

**Priority**: High
**Description**: The task store's task and pull-request list routes accept a field list and return only those fields, in larger pages. The metrics service requests only the fields it reads. This cuts the window download by roughly a factor of ten without changing any computation.

**User Stories**:
- As a dashboard user, I want 30D and 90D to load within the time budget.
- As an API consumer, I want to request only the fields I need from a list route.

**Requirements**:
- `GET /tasks` and `GET /prs` accept an optional `fields` query parameter: a comma-separated list of field names from the route's response schema.
- With `fields`, each returned record contains exactly the requested fields plus `id`. The pagination envelope (`total`, `limit`, `nextCursor` and existing flags) is unchanged, and cursor pagination behaves identically whether or not the cursor's own sort fields were requested.
- An unknown field name returns `400` with an error body naming the field. Without `fields`, responses are byte-for-byte what they are today.
- When `fields` is present, the maximum accepted `limit` is `1000`. Without `fields` the existing maximum is unchanged.
- Projection is applied at the database query where the field is a stored column, so unrequested columns are not read. Derived fields are computed only when requested.
- The metrics task-store client sends `fields` on every window read, listing exactly the fields its record types declare, and requests pages of 1000.
- The generated API description, the generated tool reference and the generated client types are regenerated in the same change.

**Acceptance Criteria**:
- [ ] A smoke test calls `GET /tasks?fields=status,repo` and asserts each record has exactly the keys `id`, `status`, `repo`.
- [ ] A smoke test calls `GET /prs?fields=notAField` and asserts `400` with the field named in the error body.
- [ ] A smoke test asserts `GET /tasks?limit=1000&fields=status` is accepted and `GET /tasks?limit=1000` without `fields` is rejected or clamped exactly as it is today.
- [ ] An integration test against a real database pages through a seeded set with `fields` set to non-sort fields and asserts every record is returned exactly once.
- [ ] An integration test asserts the metrics provider produces identical output for every metric kind from projected records and from full records of the same fixture.
- [ ] A unit test asserts the metrics client's `fields` value for each read equals the keys of the corresponding record type, so adding a field to the type without requesting it fails the test.
- [ ] The API description freshness test and the list-query caller audit pass.

**Technical Considerations**: Neither list route supports projection, grouping or selection today; unknown query parameters are rejected, so the parameter must be added to the list query schemas. The keyset cursor sorts on creation time and id, which must always be selected internally even when not requested. The metrics client's window filter depends on anchor fields (completion, merge, start and creation times, repo, status, PR link); a missing field would silently change which rows fall in the window, which is why the type-driven field list and the projected-versus-full parity test are required. New parameters surface in the generated tool reference automatically.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts` — `fields` on the list query schemas
- `app-vitals/shipwright`: `task-store/src/routes/tasks.ts` — projection and page-size rule
- `app-vitals/shipwright`: `task-store/src/routes/prs.ts` — projection and page-size rule
- `app-vitals/shipwright`: `task-store/openapi.json` — regenerated
- `app-vitals/shipwright`: `docs/mcp-tools.md` — regenerated
- `app-vitals/shipwright`: `mcp-server/src/generated-tools.ts` — regenerated
- `app-vitals/shipwright`: `admin/src/coding/task-store-types.ts` — regenerated
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — send `fields`, page size 1000
- `app-vitals/shipwright`: `metrics/src/providers/task-store-recorded.ts` — test double honors `fields`
- `app-vitals/shipwright`: `docs/task-store.md` — document the parameter

**Testing Strategy**: Layer: smoke — route contract (shape, 400s, limit rule) via in-process requests; integration for pagination against a real database and for provider parity.

---

### Feature 5: Staged loading and paged tables

**Priority**: Medium
**Description**: The page shows its headline numbers and trends first, loads sections further down only when they come into view, and shows long tables a page at a time.

**User Stories**:
- As a dashboard user, I want the KPIs and trend chart on screen first so that I can start reading while the rest loads.
- As a dashboard user, I want long tables to show the top rows with a way to see more, instead of one very long page.

**Requirements**:
- Above-the-fold sections (summary KPIs and the trends chart) load on page load and on every refresh.
- Every other section loads the first time it scrolls within one viewport height of being visible, and shows a loading placeholder of its final height until then so the page does not jump.
- On auto-refresh and on range change, only sections that have already been loaded are refetched. Sections not yet seen stay deferred.
- Tables with more than 25 rows show the first 25, sorted as they are today, with a "Show more" control that reveals 25 more per activation and a count of shown versus total rows.
- A section that fails to load shows an inline error with a retry control and does not affect other sections.
- Deferred loading and table paging apply to the authenticated and public dashboards alike.

**Acceptance Criteria**:
- [ ] An end-to-end test loads the page at 7D and asserts that, before any scrolling, requests were made only for the summary and trends endpoints.
- [ ] The same test scrolls a deferred section into view and asserts its endpoint is requested once and its content replaces the placeholder.
- [ ] An end-to-end test changes range without scrolling and asserts no request is made for sections that were never shown.
- [ ] An end-to-end test with a fixture of more than 25 rows in one table asserts 25 rows are visible, the count reads "25 of N", and activating "Show more" makes 50 visible.
- [ ] A unit test for the section-loading helper asserts a failed section load invokes only that section's error renderer and leaves others untouched.
- [ ] The "Show more" control and retry control are reachable and operable by keyboard, asserted in the end-to-end test.

**Technical Considerations**: Chart and KPI values are totals and buckets over the whole window, so paging does not apply to them; only row tables page, and paging is client-side over data already in the response. Deferral reduces work mainly for sections with their own upstream reads (system-cron work, coverage, readiness, token statistics); sections derived from the shared window download cost little once Feature 3 is in place. Build on the generation and abort logic from Feature 2 so a deferred section's response for an old range is discarded.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — section registry, deferred loading, table paging
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — placeholders and section markers
- `app-vitals/shipwright`: `metrics/src/dashboard/app.unit.test.js` — helper unit tests
- `app-vitals/shipwright`: `metrics/e2e/dashboard.e2e.ts` — staged-loading and paging tests
- `app-vitals/shipwright`: `metrics/src/fixtures/task-store-fixtures.ts` — fixture with a long table
- `app-vitals/shipwright`: `docs/metrics.md` — describe staged loading

**Testing Strategy**: Layer: e2e — scroll-triggered loading and visible row counts need a real browser; unit for the section-loading helper.

---

### Feature 6: Load-time budget check

**Priority**: Medium
**Description**: An automated check that loads the dashboard at each range against a seeded, production-sized data set and fails when a range exceeds its budget, so the page does not get slow again unnoticed.

**User Stories**:
- As a maintainer, I want a failing check when a change makes the metrics page slow, before it ships.

**Requirements**:
- A seeded task-store stand-in serves the list routes over real HTTP with the real pagination and `fields` semantics, through the real metrics HTTP client. It generates a deterministic data set of 4,000 tasks and 11,000 pull requests spread over 90 days.
- A browser test loads the dashboard at 1D, 7D, 30D and 90D and measures the time from navigation start until the above-the-fold sections have rendered data.
- Budgets: 1D and 7D within 3 seconds, 30D within 5 seconds, 90D within 8 seconds.
- The same test asserts, per range, the number of list requests the stand-in received equals the number of pages needed for one task read plus one PR read.
- The check runs with the existing end-to-end suite. It never targets a deployed environment.
- The measured time per range is written to the test output so regressions are visible before they breach the budget.

**Acceptance Criteria**:
- [ ] `task e2e` runs the budget test and it passes on the branch that completes Features 3 to 5.
- [ ] Reverting the metrics client to full-record pages of 200 against the same stand-in makes the request-count assertion fail (demonstrated once in the pull request description).
- [ ] The test output lists the measured time for each of the four ranges.
- [ ] The stand-in's generated data set is byte-identical across two runs with the same seed, asserted by a unit test.
- [ ] The end-to-end suite stays within the documented suite speed budget.

**Technical Considerations**: The existing end-to-end server uses an in-memory fixture provider with no network or paging cost, so it cannot reproduce the bottleneck; the stand-in must sit behind the real HTTP client. Wall-clock assertions in shared CI are prone to flakiness, which is why each range also has a deterministic request-count assertion; the time budgets are ceilings, not tight targets. The stand-in adds no artificial latency.

**Source Map**:
- `app-vitals/shipwright`: `metrics/e2e/test-server.ts` — second server wired to the HTTP client and stand-in
- `app-vitals/shipwright`: `metrics/e2e/dashboard.e2e.ts` — sign-in helper to reuse
- `app-vitals/shipwright`: `metrics/playwright.config.ts` — include the budget test
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — client under test
- `app-vitals/shipwright`: `docs/testing.md` — document the budget check

**Testing Strategy**: Layer: e2e — page-load time needs a real browser; unit for the deterministic seed generator.

---

## Technical Constraints

- No number on the dashboard may change. Aggregation logic stays in the metrics provider; this work changes transport, caching and page behavior only.
- The metrics service stays stateless with no database of its own.
- Existing API consumers must not break: list routes without `fields` respond exactly as they do today.
- Tests land with the code at the layer named per feature, with injected clocks and recorded or injected doubles; no module mocks and no global overrides.
- Generated files (API description, tool reference, generated tools, client types) are regenerated in the change that alters the routes.
- New environment variables follow the `SHIPWRIGHT_<SUBSERVICE>_<THING>` convention and are documented.
- No test or check may call a deployed environment.

## Scope

**In Scope**:
- Chart defaults and configurable probes for the metrics workload
- Dashboard refresh, supersede, visibility, staged loading and table paging
- Bounded, configurable provider cache covering every task-store read
- `fields` projection and the larger projected page size on the task and PR list routes
- Metrics client use of projection
- Seeded load-time budget check

**Out of Scope**:
- Database-side aggregation endpoints in the task store, and any schema migration or new index for time-window columns. Revisit only if the budget check shows the slim download cannot meet the budgets.
- Changes to how any metric is computed, bucketed or labeled
- Token statistics reads from the admin service
- Pre-computed rollups or a persistent cache
- Performance work on other admin pages, which measured at about one second or less
- Environment-specific deployment values outside this repository's chart

## Priorities & Sequence

1. Features 1 and 2 first, in parallel. They are independent of everything else and stop the restarts and stale renders.
2. Feature 3: the cache work must land before the dashboard is switched to concurrent calls, within the feature.
3. Feature 4: the task-store route change first, then the metrics client change, which depends on it being released.
4. Feature 5 after Features 2 and 3, since it builds on the generation logic and assumes the shared download.
5. Feature 6 last, after Features 3 to 5, because its budgets only pass once they are in.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1. Pod survives heavy requests | helm unit test | The contract is the rendered manifest |
| 2. Refresh that never overlaps | unit (+ one e2e) | Pure logic with injected fetch, timer and visibility; range switching verified in a browser |
| 3. One window download per load | integration (+ unit, smoke) | "One upstream read per window" is proven with a call-counting double; cache mechanics are pure; config wiring is a route-level boot |
| 4. Slim rows from the task store | smoke (+ integration) | HTTP route contract in process; pagination and parity need a real database and the provider |
| 5. Staged loading and paged tables | e2e (+ unit) | Scroll-triggered loading and visible rows need a real browser |
| 6. Load-time budget check | e2e (+ unit) | Page-load time needs a real browser; the seed generator is pure |

## Resolved Decisions

- **Data path for long ranges**: Slim projected rows downloaded once per page load, plus staged loading. — Rationale: research showed completion, merge and start times are stored as text with no supporting indexes, and most dashboard numbers need row-level logic (timezone buckets, medians, prefix grouping), so database-side aggregation would cover only a few metric kinds and require a parity test for every number. Projection changes no computation.
- **Database-side aggregation**: Not in this spec. — Rationale: as above; it becomes its own spec only if the budget check shows the budgets cannot be met.
- **Load-time budgets**: 3s at 1D and 7D, 5s at 30D, 8s at 90D, measured to above-the-fold data rendered. — Rationale: chosen by the product owner against the measured 3.2s / 17.4s / failing baseline.
- **Auto-refresh**: Keep 60 seconds on every range, never overlap, pause while the tab is hidden. — Rationale: chosen by the product owner; keeps long-range views fresh without background polling.
- **Table paging**: Client-side, 25 rows per step. — Rationale: the rows are already in the response; server paging would add requests without reducing upstream work.
- **Cache TTL**: 60 seconds by default, configurable, bounded to 16 entries. — Rationale: matches the refresh interval so one page load and its next refresh each cost one download; the bound prevents memory growth from many distinct windows under a longer TTL. _(Default chosen during the session; can be revisited before plan-session.)_
- **Concurrent dashboard calls**: Allowed only after every read shares the cache. — Rationale: sequential fetching was introduced to limit task-store connection pressure from uncached fan-out; shared in-flight reads remove that pressure.
- **Projected page size**: 1000 when `fields` is present. — Rationale: slim rows make a 1000-row page smaller than today's 200-row page, and it cuts a 90-day read from 76 requests to 16. _(Default chosen during the session; can be revisited before plan-session.)_
- **Pod defaults**: Limits 1000m CPU / 512Mi, liveness timeout 5s with 6 failures. — Rationale: the measured failure was the health endpoint not answering within 3 seconds under a 250m limit; these give headroom while later features remove the heavy requests. _(Default chosen during the session; can be revisited before plan-session.)_
- **Budget check environment**: Seeded stand-in behind the real HTTP client, inside the existing end-to-end suite. — Rationale: the in-memory fixture cannot reproduce paging cost, and production must never be a test target.

## Success Criteria

- On a production-sized data set, the dashboard shows above-the-fold data within 3 seconds at 1D and 7D, 5 seconds at 30D and 8 seconds at 90D, enforced by the budget check.
- One page load issues one task read and one PR read for its window, regardless of how many sections load.
- Viewing any range, switching ranges mid-load, and leaving the page open in a background tab cause no metrics pod restarts.
- Every number on the dashboard matches what the same data produced before this work, enforced by the projected-versus-full parity test.
- After deployment, an operator loads 30D and 90D on a real deployment and confirms both complete within budget with no liveness failures in the pod's events.
