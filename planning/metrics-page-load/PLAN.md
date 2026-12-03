# Plan: metrics-page-load

**Home repo:** app-vitals/shipwright · **Spec:** SPEC 1 (`PRODUCT-SPEC.md`) · **Pass 1**

## Design

Transport, caching and page-behavior change only. No metric computation changes.

- **Pod (F1)** — `charts/shipwright/values.yaml` gets new resource defaults and `metrics.livenessProbe` / `metrics.readinessProbe` values; `metrics-deployment.yaml` reads them (path/port stay in the template); schema and `docs/deploy-kubernetes.md` updated. Helm unit tests assert defaults and an override.
- **Refresh (F2)** — DOM-free helpers in `metrics/src/dashboard/app.js` (generation counter, AbortController per load, in-flight tick skip, visibility pause/resume), unit tested with injected fetch/timer/visibility; one e2e for range switching.
- **Cache (F3)** — `CoalescingCache` gains a 16-entry bound, sweep-on-write and LRU eviction that never evicts in-flight entries; TTL comes from `SHIPWRIGHT_METRICS_CACHE_TTL_MS` (default 60000, `0` = in-flight sharing only). Every provider read goes through it with a key of query shape + window + repo scope; strict-subset reads are derived from cached rows. Only after that is the dashboard switched from sequential to concurrent above-the-fold calls (sequential fetching existed to limit task-store connection pressure).
- **Projection (F4)** — optional `fields` on `GET /tasks` and `GET /prs`: exactly requested fields plus `id`, 400 on unknown field, max `limit` 1000 only when `fields` is present, DB-level projection for stored columns, cursor sort fields (`createdAt`, `id`) always selected internally. Shared projection helper (4.1) reused by 4.2. Generated files regenerated in the same change. The metrics client then sends a type-driven field list and pages of 1000; a parity test proves identical output from projected vs full rows.
- **Staging (F5)** — section registry; summary + trends load eagerly, the rest on scroll (one viewport ahead) with final-height placeholders; refresh/range change only refetch loaded sections; inline error + retry per section; tables page client-side 25 at a time.
- **Budget (F6)** — seeded task-store stand-in over real HTTP behind the real metrics client (4,000 tasks / 11,000 PRs / 90 days), browser budget test at 1D/7D/30D/90D, plus deterministic request-count assertions.

### Breaking-change scan
All changes are additive. `fields` is optional; list responses without it are unchanged. The one cross-component hazard: an older task store rejects unknown query params with 400, so the metrics client change (4.3) is gated on 4.2 being deployed (`4.2@deployed`; 176 shipwright tasks have `deployedAt`, none have `releasedAt`, so `@released` was not used). Safe to deploy standalone: yes for every other task.

## Tasks

| Task | Feature | Layer | Depends on | Branch | HITL | Cx | Model |
|------|---------|-------|------------|--------|------|----|-------|
| metrics-page-load-1.1 | F1 | Shared | — | feat/metrics-page-load-pod-probes | | 3 | sonnet |
| metrics-page-load-2.1 | F2 | Frontend | — | feat/metrics-page-load-refresh-supersede | | 4 | sonnet |
| metrics-page-load-3.1 | F3 | Background | — | feat/metrics-page-load-cache-bound | | 3 | sonnet |
| metrics-page-load-3.2 | F3 | Background | 3.1 | feat/metrics-page-load-provider-cache | | 5 | opus |
| metrics-page-load-3.3 | F3 | Frontend | 3.2, 2.1 | feat/metrics-page-load-concurrent-calls | | 2 | haiku |
| metrics-page-load-4.1 | F4 | API | — | feat/metrics-page-load-fields-projection (bundle) | | 4 | sonnet |
| metrics-page-load-4.2 | F4 | API | 4.1 | feat/metrics-page-load-fields-projection (bundle) | | 3 | sonnet |
| metrics-page-load-4.3 | F4 | Background | 4.2@deployed, 3.2 | feat/metrics-page-load-client-fields | | 4 | sonnet |
| metrics-page-load-5.1 | F5 | Frontend | 2.1, 3.3 | feat/metrics-page-load-staged-loading | | 4 | sonnet |
| metrics-page-load-5.2 | F5 | Frontend | 5.1 | feat/metrics-page-load-table-paging | | 3 | sonnet |
| metrics-page-load-6.1 | F6 | CLI | 4.3 | feat/metrics-page-load-budget-standin | | 4 | sonnet |
| metrics-page-load-6.2 | F6 | CLI | 6.1, 5.2 | feat/metrics-page-load-budget-check | | 3 | sonnet |

No task needs a human step (no secrets, console actions or `.claude/**` edits).

## Dependency Map

```
[START]
  ├─ 1.1  pod resources + probes
  ├─ 2.1  refresh supersede / pause
  │     ├─ 3.3 (also needs 3.2) ── 5.1 ── 5.2 ──┐
  ├─ 3.1 ── 3.2 ──┬─ 3.3                          │
  │               └─ 4.3 (also needs 4.2@deployed)│
  └─ 4.1 ── 4.2 ──── 4.3 ── 6.1 ──────────────────┴─ 6.2
```

| Task | Depends on | Blocks |
|------|-----------|--------|
| 1.1 | — | — |
| 2.1 | — | 3.3, 5.1 |
| 3.1 | — | 3.2 |
| 3.2 | 3.1 | 3.3, 4.3 |
| 3.3 | 3.2, 2.1 | 5.1 |
| 4.1 | — | 4.2 |
| 4.2 | 4.1 | 4.3 |
| 4.3 | 4.2@deployed, 3.2 | 6.1 |
| 5.1 | 2.1, 3.3 | 5.2 |
| 5.2 | 5.1 | 6.2 |
| 6.1 | 4.3 | 6.2 |
| 6.2 | 6.1, 5.2 | — |

Features 1 and 2 (and 3.1 and 4.1) have no dependencies and can run in parallel. 4.1 and 4.2 share a branch (bundle); same-branch tasks serialize automatically.

Not carried: "`task ci` passes" style statements are enforced by the repo merge gate. The final success criterion (operator loads 30D/90D on a real deployment) is a post-deploy human check and is not a task.

## Decision Log

- Cache TTL 60s, 16-entry bound, projected page size 1000, pod defaults 1000m/512Mi with liveness timeout 5s x 6 failures: confirmed by Dave as written in the spec.
- 4.3 gated with `@deployed` (not `@released`): no shipwright task has ever had `releasedAt`.
- 4.1 and 4.2 bundled in one PR to share the projection helper and one regeneration of generated files.
- Each feature maps to one or two tasks; F3 is split in three so the cache lands before the page goes concurrent.
