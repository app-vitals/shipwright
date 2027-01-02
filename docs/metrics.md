# Metrics Dashboard

> Hono service (artifact **B**) that turns Shipwright's pipeline events into analytics. Nine read-only JSON endpoints (under `/metrics/*`) served by a backend-agnostic `MetricsProvider`, plus a session-gated server-rendered dashboard. Two modes: **fixtures** (offline) and **taskstore** (live task-store + admin APIs).

## Overview

The metrics service exposes pipeline telemetry two ways: machine-readable JSON under `/metrics/*` (for tooling) and a human-facing `/dashboard`. All read endpoints are served by a backend-agnostic `MetricsProvider` interface (`metrics/src/metrics-provider.ts`). The active backend is selected at startup by `selectProviderMode()` (`metrics/src/select-provider.ts`) based on env vars, in priority order:

1. `METRICS_OFFLINE=true` → **fixtures** mode: an offline `TaskStoreProvider` over recorded cassettes (`createFixtureTaskStoreProvider()`, `metrics/src/fixtures/task-store-fixtures.ts`); auth bypassed.
2. `METRICS_TASK_STORE_URL` + `METRICS_ADMIN_URL` both `http(s)` → **taskstore** mode: live `TaskStoreProvider` (`metrics/src/providers/task-store-provider.ts`) over an `HttpTaskStoreClient` (`metrics/src/lib/task-store-client.ts`, tasks + PRs + coverage snapshots + plan documents) and an `HttpAdminMetricsClient` (`metrics/src/lib/admin-metrics-client.ts`).
3. Otherwise (default) → **taskstore** mode (server will error if URLs are missing).

Entrypoint: `metrics/src/server.ts` (standalone Bun server, default port **3460**). The app factory `createMetricsApp()` in `metrics/src/api.ts` is what tests drive via `app.request()`.

The dashboard's Chart.js is vendored, not fetched from a CDN: the service serves the Chart.js version pinned in `metrics/package.json` from its installed package at `/dashboard/chart.js` (and `/public/dashboard/chart.js` on the public mount). The dashboard shells reference only these local paths, so the page loads no third-party script host.

## API and dashboard docs

- [metrics-api.md](./metrics-api.md) — endpoints, account and repo scoping, CSV exports, system-crons and origin rules, utility routes.
- [metrics-api-responses.md](./metrics-api-responses.md) — response shapes for coverage, readiness and merged PRs.
- [metrics-dashboard.md](./metrics-dashboard.md) — dashboard panels, theme, Quality and Operations tabs, staged section loading.

## Running locally

**Preferred — offline mode** (no credentials needed):

```bash
task api        # or: task ui (same process); equivalent to METRICS_OFFLINE=true bun metrics/src/server.ts
```

Starts the metrics server with `METRICS_OFFLINE=true`, serving the dashboard at http://localhost:3460/dashboard. `server.ts` injects an offline `TaskStoreProvider` built from recorded cassettes (`createFixtureTaskStoreProvider()`, pre-recorded sample data for every query type) and bypasses session auth for `/dashboard` (serves as "Offline User"). For additional auth bypass on both `/dashboard` and `/metrics/*` (useful with `task stack`), combine with `METRICS_DASHBOARD_DEV_AUTH=true`. Safe for local dev and CI with no secrets configured.

For a full dev environment with Ctrl-C cleanup: `task dev` (supervisor: starts metrics + kills all children on Ctrl-C).

**Against the live task-store + admin services (taskstore mode):**

```bash
# Both URLs must be http(s) to select taskstore mode
export METRICS_TASK_STORE_URL=http://localhost:3002
export METRICS_TASK_STORE_TOKEN=<task-store-token>
export METRICS_ADMIN_URL=http://localhost:3000
export METRICS_INTERNAL_API_KEY=<admin-internal-key>

bun metrics/src/server.ts          # serves on :3460 (override with METRICS_API_PORT)
```

In taskstore mode, `server.ts` wires a `TaskStoreProvider` over an `HttpTaskStoreClient` (tasks + PRs + coverage snapshots) and an `HttpAdminMetricsClient` (cron-run stats). Env can also be loaded from a dotenv file (`SHIPWRIGHT_ENV_FILE`, default `~/.shipwright/.env`) — set vars are never overwritten.

**Service key scope.** `METRICS_INTERNAL_API_KEY` is sent to the admin service for exactly these routes (grepped from `metrics/src/lib/admin-metrics-client.ts` and the accounts client): `GET /accounts` (account list), `POST /principals/lookup` (viewer principal and role), `GET /agents` (agent name resolution), `GET /agents/{id}/crons`, and `GET /agents/all/cron-runs/stats` (cron-run aggregates). A `platform.read` key is sufficient from platform release 1.207.0; no `*` key is needed. The `*` key still works, so this is not a breaking change. Platform handler gates: `GET /accounts`, `POST /principals/lookup` and the stats route calls `requireAdminOrPlatformReader` (the stats route since 1.207.0; the lookup and account routes since 1.195.5); `POST /principals/lookup` is on `PLATFORM_READ_POST_ROUTES`; `GET /agents` passes platform callers via `isAdminOrSessionMember`; `GET /agents/{id}/crons` has no handler gate and is a plain GET, which `platform.read` may call.

## Auth

### Authenticated routes (`/metrics/*`)

The `/metrics/*` endpoints accept **either** credential:

- **Bearer API key** — tokens parsed from `METRICS_API_KEYS`, a comma-separated `name:token:scope` registry (same format as the admin's `SHIPWRIGHT_ADMIN_API_KEYS`; scope `*` = admin). On a chart deploy it is only set when `metrics.apiKeys.existingSecret` is configured — point it at the Secret the admin reads its registry from so the admin bearer works on both services; unset, only session-cookie access works and bearers get `401`. Scoped tokens (scope `!== "*"`) are rejected with `403` on metrics routes.
- **Session cookie** (`admin_session`) — when `METRICS_REQUIRE_OWNER_ROLE=true` and an accounts client is configured, the caller's role is resolved through `POST /principals/lookup` on that client (lowercase `owner` / `member`) and non-`owner` users get `403`. Each cookie request is also confirmed with the console (see below).
- **Account scope** — both credentials are further limited to the accounts the caller may see; see "Account selection" under [API Endpoints](./metrics-api.md#api-endpoints).

The **dashboard** is protected by the session cookie middleware; an invalid/absent session redirects to `/admin/login`. In offline mode (`METRICS_OFFLINE=true`), session auth is skipped entirely and `/dashboard` is served as "Offline User".

**Console confirmation.** The metrics service has no database, so after checking a session cookie's signature and fields it asks the console (admin service) whether the session is still live: `GET {METRICS_ADMIN_URL}/admin/session.json`, sending only the `admin_session` cookie, without following redirects, with a 5-second timeout and no caching. This applies to both `/dashboard` and cookie-authenticated `/metrics/*` requests.

| Console answer | `/dashboard` | `/metrics/*` |
|---|---|---|
| `200` | served | served |
| `401`, `403` or a redirect | redirect to `/admin/login` | `401` |
| other status, network error or timeout | `503` | `503` |

API-key requests, offline mode and `METRICS_DASHBOARD_DEV_AUTH` make no console call.

### Public routes (`/public/*`)

The `/public/*` endpoints require **no authentication**. Access is controlled by mounting the public app at a separate HTTP listener or reverse-proxy path. All public endpoints return data scoped to a pre-configured repository (set at app creation time). The removed `/public/metrics/tokens`, `/public/metrics/queue` and `/public/metrics/cost-efficiency` endpoints return `404`.

### Utility routes

`/health` and `/openapi.json` are always open (no auth required).

## Environment

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `METRICS_TASK_STORE_URL` | ✅ (taskstore mode) | — | Shipwright task-store base URL (`http(s)://…`). With `METRICS_ADMIN_URL` also set to http(s), selects taskstore mode. |
| `METRICS_TASK_STORE_TOKEN` | | — | Bearer token for the task-store service (taskstore mode). |
| `METRICS_TASK_STORE_ACCOUNT_ID` | | all accounts | Account the task-store token reads, sent as `?accountId=` on every task-store call that names no account of its own (a per-request account selection still wins). Unset, blank or `all` reads every account, on purpose: the service only reads and does not rely on any single account being selected. Chart value: `metrics.provider.taskStoreAccountId`. |
| `METRICS_OFFLINE` | | `false` | When `true`, injects fixture (cassette-backed) data and bypasses dashboard session auth. |
| `METRICS_BASE_PATH` | | — | URL path prefix the app is mounted at (e.g. `/sw`). All routes including `/dashboard` and `/metrics/*` are served under this prefix. |
| `METRICS_API_PORT` | | `3460` | Listen port. |
| `METRICS_API_KEYS` | | — | Bearer API key registry for `/metrics/*`: comma-separated `name:token:scope` (scope `*` = admin). Chart: `metrics.apiKeys.existingSecret` / `existingSecretKey`; share the admin's registry Secret to accept the admin bearer. |
| `SHIPWRIGHT_SESSION_SECRET` | | — | HS256 secret for verifying the `admin_session` cookie. |
| `METRICS_REQUIRE_OWNER_ROLE` | | `false` | When `true`, gate dashboard/API on the `owner` role, resolved via `POST /principals/lookup` on the accounts client. |
| `METRICS_ADMIN_URL` | ✅ (taskstore mode) | `http://localhost:3000` | Shipwright admin service base URL (agent name lookups, cron-run stats and confirming session cookies). With `METRICS_TASK_STORE_URL` also set to http(s), selects taskstore mode. |
| `METRICS_INTERNAL_API_KEY` | | — | Platform key for the accounts and admin-stats clients. `*` works; `platform.read` is sufficient from platform 1.207.0. See the service key scope note under taskstore mode. |
| `METRICS_DASHBOARD_DEV_AUTH` | | `false` | Bypasses `/dashboard` and `/metrics/*` auth for local dev (no login flow in `task stack`). Must not be enabled in production. |
| `SENTRY_DSN` | | — | Optional Sentry error reporting DSN. When set, the metrics service initializes Sentry and mounts error-capture middleware that reports 5xx and unhandled exceptions. When unset, Sentry is disabled (zero telemetry overhead). Env-var-only (secret). |
| `SENTRY_ENVIRONMENT` | | — | Sentry environment tag (e.g., `production`, `staging`). Defaults to `NODE_ENV` if unset, then `production`. Passed as the `environment` field in Sentry init options. Optional alongside `SENTRY_DSN`. |
| `METRICS_ADMIN_APP_URL` | | — | Base URL of the admin console used to make the dashboard toolbar's Agents/Tasks/PRs links absolute when it runs on a different origin (local `task stack`); falls back to same-origin relative links when unset. |
| `SHIPWRIGHT_METRICS_PUBLIC_MODE` | | `false` | When `true` or `1`, mounts the unauthenticated, repo-scoped `/public/*` surface alongside the authenticated routes. Requires `SHIPWRIGHT_METRICS_PUBLIC_REPO`. |
| `SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED` | | `false` | When `true` or `1`, the signed-in dashboard offers the Quality tab and serves the Quality routes; otherwise they answer 404. See "[Quality tab switch](./metrics-dashboard.md#quality-tab-switch)". |
| `SHIPWRIGHT_METRICS_PUBLIC_REPO` | | — | Repo the `/public/*` surface is scoped to. Startup throws if `SHIPWRIGHT_METRICS_PUBLIC_MODE` is on and this is unset. |
| `SHIPWRIGHT_METRICS_CACHE_TTL_MS` | | `60000` | How long (ms) a resolved task-store read is retained by the provider's read cache. Every provider read (tasks, PRs, system crons, cron tasks, coverage, readiness) goes through it, keyed by query shape, window and repo scope; a narrower read on the same window and scope (e.g. merged PRs) is derived from the cached window read, so one dashboard load issues one task list read and one PR list read per window. The cache holds at most 16 entries (expired entries are swept on every write; least-recently-used settled entries are evicted; in-flight reads are never evicted). `0` retains nothing after resolution, though concurrent identical reads still share one in-flight fetch. Must be a non-negative integer — anything else fails startup with a clear error. Helm: `metrics.provider.cacheTtlMs` (the preview profile sets `0`). |
| `GCP_PROJECT_ID` | | — | Optional — enables GCP Secret Manager as an env-absent fallback for secrets. |
| `SHIPWRIGHT_ENV_FILE` | | `~/.shipwright/.env` | Dotenv file loaded at startup (existing vars win). |

## Key Files

| File | Purpose |
|---|---|
| `metrics/src/server.ts` | Process entrypoint — env validation, provider selection, wiring, `Bun.serve`. |
| `metrics/src/api.ts` | App factory `createMetricsApp()`, route + auth middleware registration, dashboard handler. |
| `metrics/src/metrics-provider.ts` | `MetricsProvider` interface + `MetricQuery` / `MetricTable` types — the backend-agnostic read seam. |
| `metrics/src/select-provider.ts` | Pure env-to-mode selector (`selectProviderMode()`) — maps env vars to `"fixtures" \| "taskstore"` based on `METRICS_OFFLINE` and task-store URL configuration. |
| `metrics/src/providers/task-store-provider.ts` | `TaskStoreProvider` — implements `MetricsProvider` over a `TaskStoreClient` (tasks + PRs + coverage snapshots) and an `AdminMetricsClient` (cron-run stats); the live read backend for taskstore mode. When a window has completed tasks but zero PRs (typically a task-store token scoped so `GET /prs` returns nothing, which renders the Clean first review KPI as `--%`), `summary()` logs a structured `summary_zero_prs_with_tasks` warning with counts and the window only (STB-1.1). Includes graceful degradation: when admin stats endpoints fail, returns zero aggregates for that stream instead of erroring, allowing partial metrics to remain available. |
| `metrics/src/lib/task-store-client.ts` | `TaskStoreClient` interface + `HttpTaskStoreClient` impl (and `TaskStoreClientError`) — reads tasks, PRs, coverage snapshots, the readiness summary, and plan documents (for the Quality tab's `/metrics/quality/plan`) from the task-store HTTP API. |
| `metrics/src/lib/admin-metrics-client.ts` | `AdminMetricsClient` interface + `HttpAdminMetricsClient` impl (and `AdminMetricsClientError`, `AdminMetricsTimeoutError`) — reads cron-run aggregate stats from the admin service, and the adherence reads behind the Quality routes (`adherence-summary`, `adherence-trend`, `adherence-compare`, `adherence-skipped`, `adherence-runs`). Each request is bounded by `ADMIN_REQUEST_TIMEOUT_MS` (8 s, below the admin server's idle timeout); a timeout surfaces as `AdminMetricsTimeoutError`, which the adherence route answers as `504`. |
| `metrics/src/providers/task-store-recorded.ts` | `RecordedTaskStoreClient` + `RecordedAdminMetricsClient` — replay cassette data offline; back the fixtures provider and integration tests. Also includes a faulting double (`FaultingCronAdminMetricsClient`) for testing graceful degradation when admin stats endpoints fail. |
| `metrics/src/fixtures/task-store-fixtures.ts` | `createFixtureTaskStoreProvider()` — offline `TaskStoreProvider` over recorded cassettes with a fixed clock; used in offline mode and integration tests. |
| `metrics/src/secrets.ts` | Secrets resolution: env-first, optional GCP Secret Manager fallback. |
| `metrics/src/dashboard/` | Server-rendered dashboard (`dashboard-page.ts`, `app.js`, `styles.css`). |
| `metrics/src/lib/` | Shared closure: accounts client, api-auth, session middleware, env, errors, clock. |

## Shared read cache

Every task-store read the provider makes goes through one `CoalescingCache` (`metrics/src/lib/coalescing-cache.ts`) owned by each `TaskStoreProvider` instance (`metrics/src/providers/task-store-provider.ts`). Keys (`metrics/src/providers/task-store-reads.ts`) name the query shape, window and repo scope.

- **Shared in-flight download.** Concurrent identical reads share one promise, so the dashboard's parallel `/metrics/*` calls for one range (summary, trends, features, merged PRs, plus the authenticated coverage, readiness and system-crons calls) share one task list and one PR list download per window instead of fanning out.
- **Retention.** A resolved read is kept for `SHIPWRIGHT_METRICS_CACHE_TTL_MS` (default `60000`), counted from the moment it resolves. Data served from the cache can therefore be up to 60 seconds older than the task store. The dashboard auto-refreshes every 60 seconds (`REFRESH_INTERVAL` in `app.js`), so a refresh can be served from data as old as one interval.
- **Failures are not cached.** A rejected read is evicted at once, so the next request re-fetches.
- **Derived reads.** A narrower read on the same window and scope (e.g. merged PRs) is answered from the cached unfiltered window read when `isSupersetRead()` confirms it covers the filter.
- **Bounds.** At most 16 entries; expired entries are swept on writes and settled entries are evicted LRU. In-flight reads are never evicted.

The dashboard fetches its summary and trends concurrently (`fetchConcurrent` in `app.js`), and each staged section loads on its own through the section loader. Because of this sharing, the parallel calls do not multiply task-store traffic.

## Adherence: runs that did not finish

The admin service computes the adherence figures the Quality tab shows (`admin/src/coding/adherence.ts`). For dev-task, review and patch:

- A **lost** run (no completion and no skill usage) says nothing: its missing dispatch-proven steps are not counted as skipped.
- A **cut-off** run (recorded dispatches but no completion) counts those dispatches as ran. While it is the item's latest run (lost runs aside), missing dispatch-proven steps read unmeasured and the run is not judged, unless another mandatory step was skipped. Once a later run completes, missing steps are judged as usual across all the item's runs.
- On the per-run list, a cut-off run's own missing dispatch-proven steps read unmeasured. For dev-task, missing dispatch-proven steps of any later run of the same task also read unmeasured, since the unfinished run may have done them.

## Adherence: patch steps

A patch run is scored by the path it took. The **review** path is a stated `5a.6b` or `5a.7` line, or a patch-source `resolved` finding in the run window. The **CI** path is a stated `6b.6` line, or a patch write in the window that changed the CI failure fields. Rejected findings do not count, and the merge-conflict path cannot be identified.

- **5b** (review) and **6c** (CI) read ran when the run dispatched an agent for each path it took. They read skipped only when a run on that one path pushed a commit and dispatched none. Otherwise, including a step outside the known path, they read unmeasured.
- **5a.6** (review) and **6b.5** (CI) read ran, on their path, when a patch claim covers the run: one inside the run window, or one still held at its start (the last claim, release, patch or complete write before it, within the 65-minute claim TTL). The loop usually claims just before the run starts.
- **5c.5** (review) reads ran from a patch write or a patch-source resolved finding in the run window, and **6d.5** (CI) from a patch write. On a run that took both paths, 6d.5 needs a patch write that changed the CI failure fields and 5c.5 needs one that did not, or a resolved finding, so one path's write does not prove the other's. A CI upsert sent without a failure signature changes neither field, so there it counts for 5c.5, not 6d.5. These four read unmeasured otherwise, never skipped.
- **3d**, **4a.6**, **4b** and **6.5** are not measurable: 3d runs only on no-op runs, which are not scored; nothing identifies the merge-conflict path; verifying CI writes nothing to the record.
- **4c.5** reads ran when a patch write falls in the run window and the run is not known to be review-only or CI-only. Otherwise it reads unmeasured, never skipped.
- **An item with several patch runs** has each run (a stalled run and its resume count as one) scored on its own stated lines, writes and dispatches. The merged figures then read ran if any run ran the step, else skipped if any run skipped it, else unmeasured. A skip's reason comes from the run that skipped.
- **Cut-off patch runs:** while the latest run is cut off, the item is not judged when that run recorded no dispatch, whatever earlier runs dispatched, or when an earlier run's skip is held unmeasured. A cut-off run's own missing dispatch stays unmeasured after a later run completes.

## Adherence: review steps judged from the PR record

Two review steps are proven by data stored on the PR record, in the summary, trend, comparison and per-run reads alike. Neither ever reads skipped.

- **11b (mark posted)** reads ran when a `complete` write (`POST /prs/:id/complete`) falls between a run's start and end, else unmeasured: staged and already-reviewed runs do not call `complete`. The record's current `reviewState` is not read, so a later patch that resets it to `pending` changes nothing. A write that also falls inside another run of the same PR counts for neither per-run row.
- **10.4 (private-detail check)** reads ran when at least one review pass of the PR has a stored scan status and no pass is `not_recorded`, else unmeasured. Blank passes (written before the status was stored) do not count as `not_recorded`. An unmeasured 10.4 carries the reason `no scan status stored` (no source) in the per-run lookup and the skipped-steps list and CSV, unless the run stated a line for the step.
- **Stated reasons on unmeasured steps:** when a run stated a `[missed-step:<id>]` line for a step that reads unmeasured, the per-run lookup and the skipped-steps list and CSV show that text with source `self-reported`, ahead of any reason above. Only stated lines attach (gate record, then closing message), never a task or run reason. The step stays unmeasured and no rate or count changes.

## Testing

Unit + integration + smoke layers (`cd metrics && bun test`). Integration tests for the task-store backend inject `RecordedTaskStoreClient` + `RecordedAdminMetricsClient` doubles (from `metrics/src/providers/task-store-recorded.ts`) over canned cassettes and a fixed clock — pre-recorded sample results, no network calls; smoke tests drive the Hono app via `app.request()`. The suite stays fully offline with no external service URLs configured.

The dashboard client (`metrics/src/dashboard/app.js`) is a plain browser `<script>` (not an ES module) that largely handles DOM manipulation and chart rendering — untestable in-process without browser globals. Its pure logic (`fetchConcurrent`, and the Back to the plan rate and row helpers `fmtPlanRate`, `buildPlanOutcomeRows` and `buildPlanRows`) is extracted and unit-tested via a test-only export (`metrics/src/dashboard/app.unit.test.js`), while the bulk of `app.js` remains excluded from coverage as its code paths require a real browser. E2E Playwright tests cover the full dashboard UI (`metrics/e2e/dashboard.e2e.ts`).

E2E layer (`task e2e` → `cd metrics && bunx playwright test`): Playwright Chromium headless tests against a real running Bun server (`metrics/e2e/test-server.ts`). Session cookies are signed with a pinned test secret (`e2e-test-session-secret-32b`). Test file: `metrics/e2e/dashboard.e2e.ts`. Config: `metrics/playwright.config.ts`.

See [testing.md](./testing.md).

## See also

- [architecture.md](./architecture.md) — where the metrics service sits in the A→B→C→D design.
