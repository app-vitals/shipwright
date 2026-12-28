# Metrics Dashboard

> Hono service (artifact **B**) that turns Shipwright's pipeline events into analytics. Nine read-only JSON endpoints (under `/metrics/*`) served by a backend-agnostic `MetricsProvider`, plus a session-gated server-rendered dashboard. Two modes: **fixtures** (offline) and **taskstore** (live task-store + admin APIs).

## Overview

The metrics service exposes pipeline telemetry two ways: machine-readable JSON under `/metrics/*` (for tooling) and a human-facing `/dashboard`. All read endpoints are served by a backend-agnostic `MetricsProvider` interface (`metrics/src/metrics-provider.ts`). The active backend is selected at startup by `selectProviderMode()` (`metrics/src/select-provider.ts`) based on env vars, in priority order:

1. `METRICS_OFFLINE=true` → **fixtures** mode: an offline `TaskStoreProvider` over recorded cassettes (`createFixtureTaskStoreProvider()`, `metrics/src/fixtures/task-store-fixtures.ts`); auth bypassed.
2. `METRICS_TASK_STORE_URL` + `METRICS_ADMIN_URL` both `http(s)` → **taskstore** mode: live `TaskStoreProvider` (`metrics/src/providers/task-store-provider.ts`) over an `HttpTaskStoreClient` (`metrics/src/lib/task-store-client.ts`, tasks + PRs + coverage snapshots + plan documents) and an `HttpAdminMetricsClient` (`metrics/src/lib/admin-metrics-client.ts`).
3. Otherwise (default) → **taskstore** mode (server will error if URLs are missing).

Entrypoint: `metrics/src/server.ts` (standalone Bun server, default port **3460**). The app factory `createMetricsApp()` in `metrics/src/api.ts` is what tests drive via `app.request()`.

The dashboard's Chart.js is vendored, not fetched from a CDN: the service serves the Chart.js version pinned in `metrics/package.json` from its installed package at `/dashboard/chart.js` (and `/public/dashboard/chart.js` on the public mount). The dashboard shells reference only these local paths, so the page loads no third-party script host.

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

## API Endpoints

All metric endpoints are `GET`, return JSON, and accept the same date-window query params: `preset` (`today` | `7d` | `30d` | `90d`) or an explicit `from`/`to` range. `/metrics/trends` additionally accepts an optional `groupBy` (`day` | `week` | `hour`, defaults to `day`). `/metrics/merged-prs` requires `groupBy` (`day` | `week`, no default) — a missing or invalid value returns `400`.

### Authenticated routes (`/metrics/*`)

Require a bearer token (scope `"*"`) or session cookie (with `OWNER` role if required).

**Account selection.** Every `/metrics/*` read is scoped to an account. `?account=<id>` selects one account (`?accountId=<id>` is a legacy alias and wins when both are sent); empty or `all` means every account the caller may see. With neither param, a platform admin's browser session falls back to the navbar selector cookie (`shipwright_account`) when it names a known account; bearer callers never read the cookie. Who sees which accounts:

| Caller | Allowed accounts | Naming an account |
|---|---|---|
| Bearer API key | all | any known account |
| Platform-admin session (`isAdmin` claim) | all | any known account |
| Owner or member session | own account only | own account only |

Rules and failures:

- An unknown account id is `400` (`Unknown account`) for callers who may see all accounts.
- Owners and members are pinned: omitting `accountId` (or sending `all`) resolves to their own account, and naming another account is `403` (`Account not allowed`).
- The caller's account comes from a platform lookup. A failed lookup, a user with no account, or a role other than owner/member is `403` — never silently widened to all accounts.
- The selection is passed to the task store and the platform as `accountId`, and the response `meta.accountId` echoes it (`null` for all accounts).
- The public `/public/*` surface has no account selection.

**Repo filter.** `?repo=<org/repo>` narrows a response to that repo; repeat it to name several (`?repo=a/x&repo=b/y`). It is accepted on every JSON data route whose records carry a repo: `/metrics/summary`, `/metrics/trends`, `/metrics/features`, `/metrics/merged-prs`, `/metrics/coverage`, `/metrics/pr-outcomes`, `/metrics/quality/plan`, `/metrics/quality/stages`, `/metrics/quality/perfect-pr`, `/metrics/quality/sibling-usefulness` and `/metrics/quality/reviewers`. Per-repo figures of a route add up to its unfiltered figure (for example the per-repo perfect-PR counts sum to the total). A value that is not `org/repo`, or more than 20 repos in one request, is a `400`. The applied filter is echoed as `meta.filters.repo` (the list of repos, in request order, de-duplicated); `meta.filters` is absent when no filter was sent, and a response without `repo` is unchanged. Routes with no repo dimension answer `400` (`<route> has no repo dimension; the repo filter is not supported on this route`) rather than ignoring the parameter: `/metrics/system-crons` (per cron), `/metrics/runs/summary` (cron runs carry no repo), `/metrics/readiness` and `/metrics/readiness/catalogue` (fleet roll-up and static catalogue), and `/metrics/quality/adherence` (per command and step). The four adherence reads below it (`trend`, `compare`, `skipped`, `runs`) take one `repo` instead (several is a `400`) and echo it in `meta.filters.repo`. On the repo-scoped public surface the filter can only narrow the provider's own repo. Fleet-wide numbers that cannot be narrowed to a repo (the summary's cron-task and waiting-session counts, the verification-check summary on the stages route) are `null` while a filter is applied, as in public mode. Behind the filter, the provider sends the repo scope to the task store's own repeatable `repo` parameter on the task, PR and latest coverage-snapshot reads, so the store filters those rows and the client does not re-filter them. The coverage-history, sibling-usage and advisory-sibling reads take one repo only: with several repos they are read unscoped and narrowed in the client. The store's aggregate summaries (review-pass summary, edited-after-planning), which also take one repo, are read once per repo and summed.

**Compare to the previous period.** `?compare=previous` (the only value) adds the same figures for the equal-length period immediately before the range, plus the change per figure. It is accepted on the routes that return a rate or a count: `/metrics/summary`, `/metrics/merged-prs` and `/metrics/quality/perfect-pr` (and `/public/metrics/summary`, `/public/metrics/merged-prs`). The route makes a second provider call with the shifted dates and merges the two in the response; the range itself, the repo filter and the account selection apply to both calls. Periods are whole LA calendar days, inclusive: `preset=7d` on 2026-12-18 covers 12-12 to 12-18 and its previous period 12-05 to 12-11; a custom `from`/`to` shifts back by its own length. The response gains three additive fields and is otherwise unchanged:

- `previous`: the same shape as the current figures, for the previous period (`summary`: under `data`; `merged-prs`: `{ from, to, repos, trend }` under `data`; `perfect-pr`: at the top level).
- `change`: per figure, `{ absolute, relative }`. `absolute` is current minus previous; `relative` is the percent change against the previous figure's magnitude, two decimals, and is **omitted when the previous figure is zero**. When either figure is `null` (a rate with no data) `absolute` is `null` and `relative` is omitted. `summary` compares every rate and count except the complexity distribution, the no-coverage list, `shipwrightPrsMerged7d` (a fixed 7-day window that does not follow the range) and `waitingOnPersonCount` (a live count of tasks waiting now, which ignores the range); `merged-prs` gives `total`, `byOrigin` and per-repo `repos[].total`; `perfect-pr` gives the `headline` figures (`rate` is a fraction, so its change is too), `blank`, `closedWithoutMerge` and `strict`.
- `meta.compare`: `{ mode: "previous", current: { from, to }, previous: { from, to } }`, the comparison period stated as UTC instants on LA day boundaries, like `meta.dateRange`.

Any other value is a `400`. Routes with no rate or count to compare answer `400` rather than ignoring the parameter (`<route> has no rate or count to compare; the compare parameter is not supported on this route`): `/metrics/trends` (a series, not a figure), `/metrics/features`, `/metrics/coverage`, `/metrics/pr-outcomes`, `/metrics/system-crons`, `/metrics/readiness`, `/metrics/readiness/catalogue`, and the Quality routes `plan`, `stages`, `adherence`, `sibling-usefulness` and `reviewers`.

**Trend grouping.** `?groupBy=day|week` picks the bucket of a route's trend. It is accepted on `/metrics/trends` (which also takes `hour`), `/metrics/merged-prs` (required) and `/metrics/quality/perfect-pr` (default `week`; `trend.groupBy` echoes it). A week is the Monday-anchored LA week and is labelled by its Monday (`YYYY-MM-DD`); the perfect-PR trend, the trends route and the merged-PRs trend all use the same week, so their buckets line up. For `perfect-pr` the bucket label stays in `trend.weeks[].week` and holds the day itself for `groupBy=day`. `perfect-pr` also accepts `groupBy=repo` and `groupBy=account`: the trend stays weekly (`trend.groupBy` is still `day` or `week`) and the response gains `groups`, see the route row. Routes with no trend answer `400` (`<route> has no trend; the groupBy parameter is not supported on this route`).

**Cross-account aggregation.** With all accounts selected, the metrics service reads every account and merges: counts and sums add together, and ratios (for example the readiness percentage) are recomputed from the merged counts, never averaged per account. A repo that exists in more than one account is collapsed to a single row using its newest snapshot, for `/metrics/readiness` (newest `scoredAt`) and `/metrics/coverage` (newest `measuredAt`). Known limitations: the readiness `trend` is passed through unmerged (weekly aggregates have no per-repo detail, so a repo in two accounts counts in each), and a coverage delta compares against a snapshot from the same account when the store reports one.

**Dashboard account selector.** Only platform admins get the navbar account selector: a toolbar slot rendered by `renderAccountSelector()` in `admin/src/coding/account-selector-ui.ts`, passed in from `metrics/src/dashboard/dashboard-page.ts`. It lists "All accounts" (the default) plus every account. Owners and members are pinned to their own account and see no selector, as does the public dashboard. Choosing an account reloads the page with `?account=` set and writes the `shipwright_account` cookie, so the choice persists across pages; `?account=all` clears the cookie's effect. The server resolves the account for the page view (explicit param, else the cookie) and renders it into a hidden `#dashboard-account` marker that `metrics/src/dashboard/app.js` reads at boot; every `/metrics/*` call the dashboard makes carries that selection as `accountId`, including an explicit `accountId=all` for "All accounts" (with no param the API would fall back to the cookie). A cookie or `?account=` naming an account the selector does not list falls back to all accounts. If listing accounts fails the selector and marker are omitted, the dashboard sends no `accountId`, and the API default applies (the cookie account if set, else all accounts the caller may see).

| Method | Path | Description |
|---|---|---|
| GET | `/metrics/summary` | Headline totals + average cycle time over the window. |
| GET | `/metrics/accounts` | The `id` and `name` of each account the caller may see, as `{ accounts: [...] }`: every account for an API key, bearer token or platform admin session; only their own for an owner or member session (a user with no account is `403`). Not date-range scoped. |
| GET | `/metrics/me` | The caller's identity: `{ userId, email, isPlatformAdmin, accounts }` for the session cookie's user (`accounts` as in `/metrics/accounts`). An API key may add `?userId=<id>` to get the same for that user (`404` for an unknown user; `email` comes from the platform's principal lookup, else `null`). That lookup has no platform-admin flag, so a looked-up user is resolved by membership only: `isPlatformAdmin` is always `false`, and a user with no account, platform admins included, gets `accounts: []` with a `200`. `isPlatformAdmin` is reliable only for a session. An API key without `userId` gets `userId` and `email` as `null`, `isPlatformAdmin` as `false` and every account. A session ignores `userId`. No credentials is `401`. Both routes are authenticated only (no `/public` twin) and sit under the route authentication sweep. |
| GET | `/metrics/trends` | Time-series trends; supports `groupBy`. |
| GET | `/metrics/features` | Per-feature task / CI breakdown. |
| GET | `/metrics/merged-prs` | Merged PRs grouped by repo, origin, and time bucket. Requires `groupBy` (`day` \| `week`). |
| GET | `/metrics/coverage` | Latest test coverage per repo plus a line-coverage trend over the selected date range (CVT-3.1). Accepts `preset` / `from` / `to` like the other endpoints (defaults to `today`); the per-repo latest rows do not depend on the range. See the response shape below. |
| GET | `/metrics/readiness` | Fleet agent-readiness roll-up (RDY-5.1): the task store's `GET /readiness/summary`, scoped by `?accountId=` when one account is selected. With all accounts, a repo that appears in more than one account is collapsed to its newest score and the counts and percentage are recomputed from the merged rows. Accepts `?changeWindowDays=` (1, 7, 30 default, or 90; anything else is a `400`), forwarded to the task store and echoed in the response; per-repo `levelChange`, `anyOwnerRunning`, per-cron `crons` entries and failing-check `title`/`reason` pass through unchanged. Not date-range scoped. Authenticated only — no `/public/metrics/readiness` (404). See the response shape below. |
| GET | `/metrics/readiness/catalogue` | The task store's static `GET /readiness/catalogue` (levels, checks, owning crons, per-level descriptions) passed through (RDY-15.2). Authenticated only, absent from the public surface; `501` when the provider lacks it. |
| GET | `/metrics/pr-outcomes` | Read-only PR outcomes per context fingerprint (PAU-1.8): `reviewState` mix, avg `reviewCycles`/`patchCycles`, median time-to-merge over the window between the fingerprint's first and last seen (time-to-merge runs from the PR's GitHub creation time, `prCreatedAt`, falling back to the record's `createdAt`). Response carries `attribution: "window-correlation"` — a time-window correlation, not per-PR attribution. |
| GET | `/metrics/system-crons` | System-cron work (SCM-8.3), one row per registered cron per account (0 when nothing was created in range). Each row carries `accountId`; crons are per account, so the same cron id in two accounts is two rows with separate counts, and `?accountId=` narrows the rows to that account. Honors `preset`/`from`/`to`. Per cron: `fires` (distinct slots), `tasksCreated` (SC- tasks), `buckets` derived from task status + linked PR state only (`shipped` = PR merged or task merged/deployed/released; `inFlight` = PR open <24h; `stuck` = PR open >=24h or task blocked; `failed` = task cancelled; `noOp` = task done with no PR; `pending` = the rest), and `followOn.created`/`shipped` (originKind=cron, same originRef, source != system-cron). Each count is `{ count, filter }` where `filter` holds the task-store `GET /tasks` drill-down params. `meta` has `generatedAt`, `repoCount`, `accountId`. Read with the service's own account-wide `METRICS_TASK_STORE_TOKEN` (agent tokens see only a slice). |
| GET | `/metrics/runs/summary` | Runs, cost, tokens and duration by command, agent and day: the admin service's `GET /agents/all/cron-runs/summary` passed through in the response envelope (`data`, `meta`). Honors `preset`/`from`/`to` (the end day is included) and `?accountId=`; `meta.accountId` echoes the account. Cron runs carry no repo, so `?repo=` answers `400` (no repo dimension). `data` has `totals` plus `byCommand` (the dispatching phase cron's name, e.g. `shipwright-dev-task`), `byAgent` (`agentId`) and `byDay` (UTC day of start, `day`); each group is `{ runs, costUsd, tokens: { input, output, cacheRead, cacheCreation, total }, durationMs }`. Skipped ticks are not runs; `durationMs` sums completed runs only; `truncated: true` appears when the admin read hit its 50,000-run cap. The metrics service reads it with its `platform.read` key, and the admin route is denied to tools tokens (declared in `CODING_TOOLS_TOKEN_POLICY`). Answers `502` `{ error: "run summary not available" }` when the admin call fails, `504` on an admin timeout, `501` when the provider lacks it. Authenticated only; not gated by the Quality tab switch. |
| GET | `/metrics/quality/status` | Quality tab switch status: `{ "enabled": true }` when `SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED` is on. Authenticated only; answers `404` while the switch is off. See "Quality tab switch". |
| GET | `/metrics/quality/perfect-pr` | Quality tab, the perfect pull request, for `preset`/`from`/`to` and `accountId`. Only Shipwright-origin PRs with a stored verdict. `headline` is `{ perfect, missed, final, rate }` with `rate = perfect / (perfect + missed)`; a blank verdict is in neither side. `parts.commits`, `parts.ci`, `parts.review` are `{ pass, miss, unknown, rate }`, `rate = pass / (pass + miss)`, with `unknown` reported separately and never counted. `blank` and `closedWithoutMerge` are counts. `strict` is the stricter 30-day outcome as `{ perfect, known, rate }` over final merged PRs (recent PRs are not yet known). A merged PR is placed in the range by its merge time, a PR closed without merge by its verdict's evaluation time. `trend.weeks` has one bucket per Monday-anchored week in the range (`perfect`, `missed`, `final`, `blank`, `closedWithoutMerge`); `trend.releases` is always `[]` for now. Two additive extras, both absent unless asked for (a request without them returns the same JSON as before). `groupBy=repo|account` adds `groups`: `[{ key, headline, parts }]`, one entry per repo (`org/name`) or account id with a PR placed in the range, sorted by key, each with the same `headline` and `parts` shape as the top level, computed in the same read as the totals (no per-group request; an account entry has no name, the PR rows carry only the id). `includeMissed=true` adds `missedPrs`: `[{ repo, prNumber, title, missedParts, mergedAt }]` for Shipwright-origin PRs with a missed verdict placed in the range, newest first, plus `missedTotal`, the full count before `limit` (default 50, max 200); `title` and `mergedAt` are `null` when unknown and `missedParts` lists `commits`, `ci`, `review`. With `compare=previous`, `groups` and `missedPrs` describe the current period only. The repo filter and account scope apply to both. Read with one PR list request series using the route's own field list, so the Operations reads gain no fields. Authenticated only; `404` while the Quality tab switch is off, `501` when the provider lacks it. |
| GET | `/metrics/quality/stages` | Quality tab, stage by stage: the numbers of the six cards (PRD, plan session, dev task, review, patch, ship) that existing task-store lists can supply, for `preset`/`from`/`to` and `accountId`. Each number is `{ value, unit, numerator, denominator, note? }`; `value` is `null` (never `0`) when the number is not available: its summary does not exist yet (`review.findingsPerReview`), the edited-after-planning summary is missing or its call fails (`planSession.editedAfterPlanning`, read from the task store's `GET /task-summaries/edited-after-planning`), or its denominator is empty. `devTask.verificationChecks` is checks passed out of checks run (skipped and timed-out checks are not run), from one `GET /verification-checks/summary` request; a failed read is logged and leaves it `null`. That summary has no repo filter, so a repo-scoped provider (such as the public-mode one) does not read it and the number is `null` there, rather than showing account-wide counts beside repo-scoped ones. Read with list requests (created-in-range dev tasks, PRs, windowed tasks, one specs read) plus those two summary reads, never one request per task or per PR. **`review.timeToReviewHours` is exact only for PRs reviewed once**: the PR's reviewed time is overwritten on each review cycle, so a PR reviewed more than once is measured to its last review (the number carries this as `note`). `patch.blockedAfterRepeatedCiFailures` counts auto-blocked PRs with at least 2 consecutive identical CI failures (the stored block reason is not relied on). Authenticated only; `404` while the Quality tab switch is off. |
| GET | `/metrics/quality/reviewers` | Quality tab reviewers table (metrics-quality-tab 5.6): the task store's `GET /review-passes/summary` over the selected range (`preset` or `from`/`to`; `since` inclusive, `until` exclusive, the end day included), scoped by `?accountId=` and the provider's repo. `{ reviewers }` has one row per reviewer type present in the range: `passes`, `returned`, `survived`, `posted`, `caughtAlone`, `alsoRaised`, `findingsPerPass` (`returned / passes`) and `shareUpheld` (`{ survived, returned, ratio }`, `ratio` is `null` when the reviewer returned nothing). `ranWhenConfigured` is `{ "available": false, "value": null }`: the adherence summary does not carry it. Findings rejected at patch are not returned and there is no field for them. Authenticated only; `404` while the Quality tab is off, `501` when the provider lacks it. |
| GET | `/metrics/quality/sibling-usefulness` | How useful sibling repos were to reviews, per repo and in total over the selected range (`preset` or `from`/`to`, end day included), scoped by `?accountId=` and the provider's repo. Read from the task store's `GET /review-passes/sibling-usage` (reviewer rows of passes created in the range) and `GET /review-findings/advisory-siblings` (advisory findings created in the range), both cursor-walked; only pass-level fields are used, never a finding's or reviewer's text. `{ from, to, repos, total, meta }`; each `repos` row (by repo name) and `total` have `reviewsWithSiblingsOffered` and `reviewsWithSiblingOpened` (review passes, each counted once), `advisoryFindings`, `advisoryVerified` and `verifiedShare` (findings the verifier substantiated; `0` with no findings), `advisoryNotRaisedBySameRepo` (advisory findings raised only by reviewers that opened a sibling in that pass) and `scan` (`statusCounts` of passes by `privateScanStatus`, `durationMs` `p50` and `p95` of `privateScanMs` (passes with status `skipped` left out), nearest rank, `0` when none was recorded). An empty window returns no repos and zeros in `total`. Authenticated only; `404` while the Quality tab is off, `501` when the provider lacks it. |
| GET | `/metrics/quality/adherence` | Quality tab, skill adherence summary (metrics-quality-tab 5.8): the admin service's `GET /agents/all/cron-runs/adherence-summary` passed through. Per command (dev-task, review, patch) the judged `runs`, `adherentRuns` and per required step the `followed`, `skipped` and `unmeasured` counts. `skipped` is split into `skippedWithReason` (with `skippedWithReasonBySource`, the count per reason source) and `skippedNoReason` (no reason given or not recorded); the two sum to `skipped`. `skippedNoReason` is split again into `skippedNoReasonGiven` and `skippedNotRecorded`, which sum to it. A reason the run stated itself counts as `self-reported`. Scoped to the picker's account via `accountId`; range is `preset` or `from`/`to` (the end day is included). Answers `502` `{ "error": "adherence not available" }` when the admin call fails, and `504` `{ "error": "adherence summary timed out waiting for the admin service" }` when the admin service does not answer within the client timeout (`ADMIN_REQUEST_TIMEOUT_MS`, 8 s). Authenticated only; `404` while the Quality tab is off. See "Adherence source" below. |
| GET | `/metrics/quality/adherence/trend` | Adherence by `groupBy=week` (default, Monday-anchored UTC) or `day`: the admin service's `GET /agents/all/cron-runs/adherence-trend` passed through. Per command and bucket the judged `runs`, `adherentRuns`, `rate` and per step the followed, skipped and unmeasured counts (`skippedNoReason` split into `skippedNoReasonGiven` and `skippedNotRecorded`, as in the summary). Filters `repo` (one repo; several is a `400`), `command` and `agent` are echoed in `meta.filters`. `compare` answers `400`. Same range, account scope, `502`/`504` and Quality-off `404` as the summary route. |
| GET | `/metrics/quality/adherence/compare` | One command (`command`, default dev-task) over the range against the equal-length period just before it (`compare=previous`, the only mode; `meta.compare` states both periods), from the admin `adherence-compare` read: each period's `rate` and run counts, the change, and, when both periods have `minRuns` runs (default 20), per step the skipped share per period ordered by contribution, reasons behind worsened steps (`noReason` split into `noReasonGiven` and `notRecorded`) and splits by repo, agent, command variant and plugin version; otherwise `enoughData: false` with counts only. Filters as the trend route. Same errors. |
| GET | `/metrics/quality/adherence/skipped` | The rows behind the skipped-steps CSV as JSON, from the admin `adherence-skipped` read: `command`, `runId`, `startedAt`, `repo`, `prNumber`, `stepNumber`, `title`, `status`, `reason`, `reasonSource`, with `total` and `nextOffset`. Paged by `limit` (default 100, max 1000) and `offset`; filters as the trend route. Works with an API key. Same errors. |
| GET | `/metrics/quality/adherence/runs` | Every run on one task or PR (`itemId`, required), oldest first, each with its steps (`ran`, `skipped`, `unmeasured`, with the stored reason), from the admin `adherence-runs` read. `command` narrows it; the range is optional (absent = the item's whole history). Same errors. |
| GET | `/metrics/quality/plan` | Back to the plan. Honors `preset`/`from`/`to` and `?accountId=`. Returns `byComplexity`, `byEntryPoint` and `byModel` (one group per planned complexity, starting point or model, `key: null` for tasks with no complexity or model). `byEntryPoint` groups by where the work started, derived on read from the task and never stored: `prd` (a plan and a spec document), `plan-session` (a plan, no spec), `cron`, `skill`, `task` (made by hand, origin `human`) or `unknown` (no origin); a task on a pull request takes the starting point of that pull request's first task, and a task with no pull request its own. It has the same group shape as `byComplexity` and `plans` (only plans with ten or more tasks in range, worst share perfect first: `planDocumentId`, `session`, `pluginVersion`, `model`, `ranBy`, `stamped`, `tasks`, `perfect`, `editedAfterPlanning`). `editedAfterPlanning` is `{ edited, tasks }`: the plan's tasks edited after planning out of the plan's tasks in range, from one task-store `GET /task-summaries/edited-after-planning?planDocumentId=` call per listed plan (in parallel); it is `null` (not available) when that call fails or the store has no summary. Each group carries `tasks` plus `commits`, `ci`, `review` and `overall`, every rate as `{ pass, known }`. The unit is the task: a task takes the verdict of its pull request (joined by repo and PR number, so tasks sharing a PR each take it); a task with no PR, or whose PR verdict is not perfect or missed (blank, closed without merge, never evaluated), counts in `tasks` and in no rate, and an unknown part stays out of that part's rate. A plan with no stamp (older plugin, development checkout, or no plan document) has `stamped: false` and null stamp fields. Reads tasks with the route's own field list, PRs with only their verdict fields (no date window) and plan documents in one unpaged request. Quality switch only (`404` while off); authenticated only. |
| GET | `/metrics/export/<group>` | CSV export of the rows behind one chart or group; see "CSV exports" below. Session-only. |
| GET | `/dashboard` | Server-rendered dashboard HTML (session-gated). |
| GET | `/dashboard/*` | Static dashboard assets (`styles.css`, `app.js`, and `chart.js`, the pinned Chart.js bundle). |
| GET | `/dashboard/chart.js` | Pinned Chart.js 4.6.4 UMD bundle, served from the installed `chart.js` package (1-day `Cache-Control`). The shells load it from here, not from a CDN. Session-gated like the rest of `/dashboard`. |

**Adherence source (metrics-quality-tab 4.5).** The Quality tab's adherence section reads the admin service's summarised report, `GET /agents/all/cron-runs/adherence-summary`, with the metrics service key (a `platform.read` key). The summary is per command (dev task, review, patch): runs judged, runs that followed every measured required step, and per step title, proof kind and followed / skipped / unmeasured counts, with skipped split into `skippedWithReason` (and `skippedWithReasonBySource`) and `skippedNoReason`. A reason the run stated itself counts as `self-reported`. Self-reported steps (`[step-ran:<id>]` lines) are read in the summary, trend and comparison: a recorded line counts the step as followed, otherwise it is unmeasured, never skipped. They come from the same records, in the same order, as the reasons below; merge is not one of the summary's commands, so its counts are read from the trend with `command=merge`. Review step 10.4 is proven by a stored scan status on the review pass, not by a line, and still reads unmeasured in the summary. For dev task and review a reason is read from the run's gate record first (the task's gate events for dev task, the PR record's for review) and, when that has no line for the step, from the run's closing-message event; for patch from the PR record's closing-message event. The per-run reads and the bulk reads use this same order. `skippedNoReason` is split into `skippedNoReasonGiven` (a gate record or closing-message event matched the run and has no line for the step) and `skippedNotRecorded` (neither exists); the two sum to it, in the summary and in every trend bucket. The period comparison has no `skippedNoReason`: a worsened step's `reasons` carry `noReasonGiven` and `notRecorded` beside `noReason`, which they sum to. A verification check, docs skip reason or task block still ranks as a reason. Dev-task and review runs from before their closing-message events carried stated lines have those lines only as message text, so they read as giving no reason. A reason is display data and never changes a step's status or a rate. A task store that does not return these events yet leaves those reasons absent; no backfill is needed, as they are computed on read from events already stored. Runs whose record was lost are not scored as skipping steps: a run's skill usage is written only when it completes, so a run cut off by an agent restart (or still running) has no `completedAt` and no usage rows, and a later run that finds the work done does not repeat those steps. Read at request time (no backfill), a dispatch-proven step with no dispatch reads `unmeasured`, never `skipped`, when a task's run lost its record (review and patch: lost passes are ignored, and an item with only lost passes reads `unmeasured`). A run held back only by that is counted as neither adherent nor non-adherent: it is left out of `runs` and `adherentRuns` and reported as `notJudgedRuns`; a run with another mandatory step really skipped stays non-adherent. Review dispatch (step 7) is judged against the reviewer list in force when the review ran, not the list configured now: each completed pass is matched to the gate event the agent recorded on the PR record when it ended (`field = gate`, `method = recordGate`, run id first, then time for older events), and the types recorded missing on any pass and not dispatched in any completed pass of the PR are the misses (none left reads `ran`). With no recorded `pass` or `miss` for the PR (no event, a failed read, only `exempt`), every type on the current list dispatched reads `ran`, no reviewer dispatched reads `skipped`, and anything in between reads `unmeasured` because the list at the time is not known; that run is counted in `notJudgedRuns` (per-item rows show the reason `reviewer list at the time is not known`). The summary reads the gate and closing-message events once per window, joined onto the task and PR rows of the task store's `GET /adherence-facts` (paged, account scoped, read-only, no closing-message text), so its request count does not grow with the run count; if the read fails, the summary is still returned with every run unenriched. Applied when reading; no backfill. It carries no per-run rows, so the adherence export is one line per command and step. The caller passes the viewer's account in `accountId`; the metrics service must not omit it for an account viewer, because an omitted account means every account.

**CSV exports.** Five session-only routes stream the rows behind each Operations group as `text/csv` with `Content-Disposition: attachment`; with the Quality tab switch on, five more (`/metrics/export/quality/perfect-pr`, `/metrics/export/quality/reviewers`, `/metrics/export/quality/plan`, `/metrics/export/quality/adherence` and `/metrics/export/quality/adherence-skipped`) are added. They honor `preset`/`from`/`to` and the account selection like the other `/metrics/*` reads.

| Route | One line per | Columns |
|---|---|---|
| `/metrics/export/merged-prs` | Merged PR | `repo, number, title, opened_by, author, merged_at, task` |
| `/metrics/export/headline` | Completed task (`merged`, `done`, `deployed`, `released`) | `id, title, session, repo, source, status, model, complexity, started_at, pr_opened_at, merged_at, deployed_at, pr_number` |
| `/metrics/export/system-crons` | Cron-created task (`source = system-cron`, created in range) | `cron, repo, outcome, pr_number, created_at` (`outcome` is the same bucket as `/metrics/system-crons`) |
| `/metrics/export/coverage` | Coverage snapshot measured in range | `repo, commit, lines_covered, lines_total, branches_covered, branches_total, functions_covered, functions_total, measured_at` |
| `/metrics/export/readiness` | Repo and failing check (a repo with none has one line with its level) | `repo, level, check, owning_cron` |
| `/metrics/export/quality/perfect-pr` (Quality switch on only; `404` while off) | Shipwright-origin PR with a stored verdict, in the range by merge time (or evaluation time when closed without merge) | `repo, number, title, opened_at, merged_at, commits_at_open, commits_at_merge, ci_fix_attempts, review_rounds, patch_rounds, commits_verdict, ci_verdict, review_verdict, outcome, parts_missed, tasks, entry_point, plugin_version` (`plugin_version` is the PR's patch stamp, else its first linked task's dev-task stamp; blank when neither exists) |
| `/metrics/export/quality/reviewers` (Quality switch on only; `404` while off) | Review finding created in the range | `repo, pr_number, pass, reviewers, verification, posted, file, line, title, severity, category, confidence, criteria_coverage, plugin_version, thread_id, outcome` (`reviewers` joined with `;`, `posted` as `true`/`false`, `pass` is the review pass key, `pr_number` is blank when the PR record is not found, `severity`, `category` and `confidence` are blank for findings stored before those fields existed; `criteria_coverage` is `named`, `not_named` or `no_task`, the verifier's judgment of whether the linked task's text named the finding, and blank when not recorded; `plugin_version` is the stamp of the finding's review pass, blank when the pass has none); `thread_id` is the GitHub review thread node id, blank when not recorded; `outcome` is derived by the task store on read and is one of `fixed`, `rejected`, `open at merge`, `not posted` or `unknown`) |
| `/metrics/export/quality/plan` (Quality switch on only; `404` while off) | Task in the range (the back-to-the-plan window), with its pull request's verdict outcome (blank when it has no PR or no verdict) | `id, title, session, plan, spec, planned_model, planned_complexity, pr_number, outcome, entry_point` |
| `/metrics/export/quality/adherence` (Quality switch on only; `404` while off) | Command and required step, from the admin service's adherence summary | `command, step, proof_kind, followed, skipped, skipped_with_reason, skipped_no_reason, unmeasured, plugin_version, skipped_no_reason_given, skipped_not_recorded` (`skipped_with_reason` plus `skipped_no_reason` equals `skipped`; `skipped_no_reason_given` (the run gave none) plus `skipped_not_recorded` (nothing recorded) equals `skipped_no_reason`, and both are blank when the admin service sends no such split; a skip whose only reason the run stated itself (`self-reported`) counts in `skipped_with_reason`; `plugin_version` is always blank because the summary aggregates many runs) |
| `/metrics/export/quality/adherence-skipped` (Quality switch on only; `404` while off) | Run and skipped required step, from the admin detailed report's per-run rows (`itemRuns=all`, one row per run: only a stalled run and its resume, sharing a session id, merge) for dev-task, review and patch over the same range and account scope as the adherence export | `command, run_id, started_at, repo, pr_number, step, step_title, reason, reason_source` (`reason` is the stored reason, `no reason given` when the run has a gate record or closing-message event with nothing for the step, or `not recorded` when it has neither; an `unmeasured` step with a reason also has a line: a run that never finished reads `run did not finish; no record` (no source), and for dev-task a later run of the same task whose missing dispatch may belong to that run keeps a reason it stated itself (`self-reported`); `reason_source` labels where it came from, e.g. `self-reported` for a reason the run stated itself (from its gate record first, then its closing-message event; patch has only the latter; matched by step number, `step-` prefix or a fixed alias, case-insensitively; an unmatched id is ignored) or `docs-skip` for the task's stored docs-refresh skip reason on step 8.5 of an item with a single run, and is blank when there is none; `repo` and `pr_number` are blank when the PR is unknown) |

- The file name is `shipwright-<group>-<account|all>-<from>_to_<to>.csv`, where `/` in the group is replaced by `_` (so the Quality exports are `shipwright-quality_perfect-pr-...`, `shipwright-quality_reviewers-...` and `shipwright-quality_plan-...` and `shipwright-quality_adherence-...`).
- A bearer-only API key is refused (`401`/`403`); a member naming another account is `403`. A platform admin's all-accounts export reads each account in turn and prepends an `account` column; a single-account export has none.
- Reads bypass the read cache and are written as rows are read, with no row cap. Text cells are CSV-escaped and formula-neutralised (`lib/csv.ts`). The last line of a complete file is `# end,<rows>`; a file without it was truncated. An empty export is the header row plus that line.
- Not served on the public surface (`/public/metrics/export/*` is `404`).
- Each group has an **Export CSV** button in its section header on the Operations tab (Overview for `headline`, then Merged PRs, Coverage, Readiness and System crons); on the Quality tab the Perfect PR, Back to the plan, Reviewers and Adherence sections each have one. The link carries the selected range and, for a platform admin, the account selection (`accountId=all` for every account); `app.js` rewrites it when the range changes. The public dashboard renders no export button.

**Clean first review.** `/metrics/summary` and `/public/metrics/summary` return `cleanFirstReviewTotal` (denominator), `cleanFirstReviewClean` (numerator) and `cleanFirstReviewRate` (percent, `null` when the denominator is 0). The denominator is merged, `origin: "shipwright"` PRs in the range with at least one review cycle (`reviewCycles >= 1`); the numerator is those with no patch cycle (`patchCycles = 0`). Open PRs, PRs of another origin and merged PRs that were never reviewed are excluded. `/metrics/trends` rows carry the same pair per period (`cleanFirstReviewTotal`, `cleanFirstReviewClean`, bucketed by merge date) so the drill-down matches the headline. This replaces the former Review SHIP IT Rate, total reviews, SHIP IT count, review iterations and the old feature-table review column (`reviewShipItRate` is gone from `/metrics/features`). The Pipeline Quality "Clean first review" panel is gone; the figure appears as the feature-table "Clean first review" column on the Quality tab and as the public headline tile (switch on; clicking it opens the `clean-first-review` trend drill-down). `/metrics/features` rows carry `cleanFirstReviewTotal`, `cleanFirstReviewClean` and `cleanFirstReviewRate` per feature prefix, computed with the same helpers as the summary (`cleanFirstReviewCounts` in `task-store-provider.ts`) over the PRs linked to the feature's completed tasks by repo and PR number; the public headline row has its own Clean first review tile.

**Corrected summary and trends fields.** The dashboard labels now say what is counted. "CI Gates" / "Total gates" became **Tasks with a CI result** (`ciGatesTotal`, the denominator of `ciFirstPassRate`; `ciFirstPass` is the numerator); "Avg actual hours" became **Cycle time (start to merge)** (`avgCycleTimeHours`). Cycle time has one calculation (`avgPositiveCycleHours` in `task-store-provider.ts`: mean of start-to-merge hours over completed tasks with a positive duration) shared by the summary tile, the trends series and the feature-table "Avg Hrs" column (`avgActualH` on `/metrics/features`). **Tasks Completed** counts tasks that reached `merged`, `done`, `deployed` or `released` in the range. The Simplify Fixes panel shows totals: `simplifyTotalFixes` is the sum of the five category totals (`simplifyTotalDry`, `simplifyTotalDeadCode`, `simplifyTotalNaming`, `simplifyTotalComplexity`, `simplifyTotalConsistency`), which replace the former `simplifyAvg*` averages; trends rows carry the same per-period totals and `simplifyFixes` is their sum. The always-null or unsourced fields `avgRetries`, `avgFilesChanged`, `avgFixCascadeDepth`, `avgReviewFindings`, the duplicate `avgActualHours`, and the per-task coverage pair `coverageReports` / `avgCoverageDelta` (with the Pipeline Quality "Coverage" panel) are removed from `/metrics/summary` and `/metrics/trends`. The separate "Coverage by repo" section and `/metrics/coverage` are unchanged. Each ratio tile shows its numerator and denominator and a tooltip stating what is counted out of what. The headline differs by surface: the public headline is Tasks Completed and Shipwright PRs Merged, plus the CI first-pass rate and Clean first review ratio tiles when the Quality switch is on; the operator headline shows Shipwright PRs Merged (with a 7-day figure that always covers the last 7 days), Tasks Completed, system-cron tasks created (with how many shipped a PR) and Shipwright share (Shipwright PRs as a share of all merged PRs in the range). The operator headline carries no CI first-pass or Clean first review tile.

**Deploy order for this field change.** The dashboard ships inside the metrics service, so the API and dashboard change together. The marketing site (`site/src/pages/index.astro`) reads `cleanFirstReviewRate` from `/public/metrics/summary` at build time. Deploy the metrics service first, then rebuild the site. If the site is rebuilt against an older metrics service, the tile shows `—` until the next build; a site already built is static and is not affected by the API change. Any other client still reading `reviewShipItRate`, `reviewsShipIt`, `reviewsTotal`, `avgReviewIterations` or the trends `reviews` / `reviewsShipIt` fields must move to the new fields before the metrics service deploys.

### Public routes (`/public/*`)

**No authentication required.** Read-only; narrowed to a configured repository scope.

| Method | Path | Description |
|---|---|---|
| GET | `/public/metrics/summary` | Headline totals + average cycle time over the window. |
| GET | `/public/metrics/trends` | Time-series trends; supports `groupBy`. |
| GET | `/public/metrics/features` | Per-feature task / CI breakdown. |
| GET | `/public/metrics/merged-prs` | Merged PRs grouped by repo, origin, and time bucket, scoped to the configured public repo. Requires `groupBy` (`day` \| `week`). |
| GET | `/public/dashboard` | Server-rendered dashboard HTML (no session required). |
| GET | `/public/dashboard/chart.js` | Same pinned Chart.js 4.6.4 bundle as `/dashboard/chart.js`, unauthenticated (1-day `Cache-Control`). |

### `/metrics/coverage` response shape

Authenticated only — there is deliberately no `/public/metrics/coverage` (it returns `404`). Same bearer-token / session auth as the other `/metrics/*` routes. The data comes from the task store's `GET /coverage-snapshots/latest` and `GET /coverage-snapshots`, read with the same bearer token the `/prs` calls use; offline/fixtures mode serves canned snapshots.

```jsonc
{
  "data": {
    "repos": [
      {
        "repo": "org/repo",
        "linesPct": 82.5,
        "branchesPct": 75.5,      // null when the reporter sent no branch counts
        "functionsPct": 90,       // null when the reporter sent no function counts
        "commitSha": "f6e5d4c3b2a1",
        "measuredAt": "2026-06-18T12:00:00.000Z",
        "deltaVsPrevious": 1.5,   // linesPct minus the previous snapshot's; null with a single snapshot
        "stale": false            // true when measuredAt is more than 14 days old
      }
    ],
    "trend": [
      { "repo": "org/repo", "measuredAt": "2026-06-10T12:00:00.000Z", "commitSha": "a1b2c3d4e5f6", "linesPct": 81 }
    ]
  },
  "meta": { /* standard envelope */ }
}
```

`repos` holds the newest snapshot per repo, ordered by repo. `trend` holds every snapshot whose `measuredAt` falls inside the requested date range (`preset` or `from`/`to`, defaulting to `today`), oldest first. Staleness is judged against the service clock.

### `/metrics/readiness` response shape

Authenticated only — there is deliberately no `/public/metrics/readiness` (it returns `404`). The data is the task store's `GET /readiness/summary` (RDY-4.1), read with the service's own bearer token and returned unchanged inside the standard envelope; offline/fixtures mode serves a canned summary. A provider without readiness support answers `501`.

```jsonc
{
  "data": {
    "changeWindowDays": 30,        // echoed from ?changeWindowDays= (default 30); the window every levelChange uses
    "percentAtOrAboveFloor": 50,   // % of non-stale repos at Level 3+; null when none
    "repoCount": 2,                // non-stale repos behind the percentage
    "staleCount": 1,               // repos whose latest snapshot is over 7 days old or was recorded under an older catalogue version
    "levelDistribution": { "0": 0, "1": 0, "2": 1, "3": 0, "4": 1, "5": 0 },
    "repos": [
      {
        "repo": "org/repo",
        "level": 2,
        "levelChange": 1,          // level now minus the level at the window start; null when unknown or stale
        "anyOwnerRunning": false,  // true when at least one owning system cron is enabled and covers the repo
        "failingChecks": [
          { "id": "preview-environment", "title": "Preview environment", "reason": "no preview workflow", "level": 3, "owner": "environments", "ownerRunning": false }
        ],
        "cronLevels": { "environments": 2, "docs-freshness": 4 },   // level per system cron id; null when stale
        "crons": [
          { "cron": "environments", "level": 2, "levelChange": 1, "cronOff": null, "failingAtNextLevel": true, "openTasks": 1, "waitingTasks": 0, "session": "environments-repo" }
        ],                         // one entry per owning cron; empty when stale. cronOff: "disabled" | "out_of_scope" | null
        "scoredAt": "2026-06-18T12:00:00.000Z",
        "stale": false
      }
    ],
    "trend": [
      { "weekStart": "2026-06-13T12:00:00.000Z", "weekEnd": "2026-06-20T12:00:00.000Z", "percentAtOrAboveFloor": 50, "repoCount": 2 }
    ]                              // 12 weekly points, oldest first
  },
  "meta": { /* standard envelope */ }
}
```

`ownerRunning` is computed by the task store: false when the owner system cron is disabled, missing or not scoped to the repo (the `operator` owner is always true).

### `/metrics/merged-prs` and `/public/metrics/merged-prs` response shape

Both routes return the same envelope shape (`data` scoped to all repos on the authenticated route, to the configured public repo on the public route):

```jsonc
{
  "data": {
    "from": "2026-06-01T00:00:00.000Z",
    "to": "2026-06-07T23:59:59.999Z",
    "groupBy": "week",
    "repos": [
      {
        "repo": "org/repo",
        "total": 10,
        "byOrigin": { "shipwright": 4, "ci": 2, "dependency_bot": 3, "human": 1, "unknown": 0 },
        "avgCommitCount": 4,
        "commitBreakdown": { "docsRefresh": 0.5, "reviewPatch": 1.5, "ciFix": 0.5, "implementation": 1.5 }
      }
    ],
    "trend": [
      {
        "period": "2026-06-01",
        "repo": "org/repo",
        "byOrigin": { "shipwright": 2, "ci": 1, "dependency_bot": 0, "human": 0, "unknown": 0 }
      }
    ]
  },
  "meta": { "dateRange": { "from": "…", "to": "…" }, "generatedAt": "…", "queryTimeMs": 3 }
}
```

`repos[]` totals each merged PR in the window by repo × origin; `trend[]` breaks the same counts down by time bucket (`period`, a day `YYYY-MM-DD` or Monday-anchored ISO-week start date depending on `groupBy`) × repo. Origin follows the POM-1.1 taxonomy (`shipwright | ci | dependency_bot | human`); a PR whose origin was never stamped (`null`) is counted under `unknown`. Only `state:"merged"` PRs are counted — open and closed PRs are excluded.

**`avgCommitCount` / `commitBreakdown` (CPP-1.3):** each `repos[]` entry also reports the average real commit count per merged PR, scoped to `origin: "shipwright"` PRs with a non-null `commitCount` in the window (the "qualifying" set). `avgCommitCount` is `commitSum / qualifyingCount`; `commitBreakdown` splits that same average across the four pipeline phases the task-store's census sweep tracks — `docsRefresh`, `reviewPatch`, `ciFix`, `implementation` (each phase's summed commit count / `qualifyingCount`, so all five numbers sit on the same per-PR scale and the four breakdown values sum to `avgCommitCount`). A qualifying PR with a null value on one breakdown field (e.g. `commitsCiFix: null`) contributes `0` to that field's sum — only `commitCount` itself gates qualification. **When a repo/window has zero qualifying PRs, both `avgCommitCount` and `commitBreakdown` are `null`** (the whole breakdown object, not a partially-null one) — never `0`, since `0` would misleadingly read as "PRs merged with zero commits" rather than "no data."

**CI first-pass rate vs. commits-per-PR — do not conflate these.** They measure different things, from different systems, at different points in the pipeline:

- **CI first-pass rate** was a per-*task* metric (`% tasks with ci_fix_attempts == 0`) scoped to `/shipwright:dev-task`'s own pre-PR-open CI retry loop — how many times the CI-fix subagent had to retry before the PR was ever opened. It came from the legacy JSONL per-task metrics stream, which has since been retired (CPP-2.1); this service never had an equivalent endpoint for it, so there is no first-pass-rate figure served alongside commits-per-PR today.
- **commits-per-PR** (`avgCommitCount`/`commitBreakdown`, this endpoint) is a per-*PR* metric: the PR's real total commit count across **every** phase of its life — initial implementation, any review/patch cycles, any CI fixes *after* the PR was opened, and any docs-refresh commits — sourced from the task-store's `PullRequest.commitCount`/`commits*` columns, populated by the census sweep (CPP-1.1).

A task could have `ci_fix_attempts == 0` (a clean pre-open CI run) and still end up with a high `commitCount` from several rounds of post-open review/patch cycles, or vice versa — the two were never interchangeable, so don't read `avgCommitCount` as a proxy for how cleanly CI passed.

The dashboard renders commit data in two panels:

- **"PR Commits"** — fleet-wide weighted-average commits per Shipwright PR (weighted by shipwright PR count per repo), broken down by pipeline phase (docs refresh, review patch, CI fix, implementation). Repos with no shipwright PRs or null `avgCommitCount` are excluded from the calculation.
- **"Merged PRs by repo"** — breakdown of merged PRs by repo and origin (shipwright, ci, dependency_bot, human, unknown) as two Chart.js charts: a stacked bar chart (one bar per repo, segments stacked by origin, tooltip shows % of repo total) and a trend line chart (one line per origin over time), plus a repo picker that filters the trend chart when more than one repo has merged PRs in range.

- **"Coverage by repo"** (CVT-3.2) — reads `/metrics/coverage`. A table with one row per repo (lines %, change vs. the previous snapshot in percentage points, last measured date; rows flagged `stale` are dimmed and badged), plus a line trend chart with one point per snapshot within the selected date range and a repo picker (all repos, or one) that restricts the chart to that repo's series. When no snapshots exist, the section shows an empty state explaining that a repo starts reporting when its CI posts a coverage report to the task store (`POST /coverage-snapshots`). Above the table, a repo-health line names the repos with merged PRs in the selected range that have no coverage snapshot (from `noCoverageRepos` on `/metrics/summary`); the line is hidden when every such repo reports coverage. The section is authenticated-only and is omitted entirely from the public read-only dashboard (the page does not fetch `/metrics/coverage` there). The existing per-task "Coverage" panel in Pipeline Quality (reports count and avg delta from `/metrics/summary`) is unchanged.

- **"Readiness by repo"** (RDY-5.1, RDY-15.3) — reads `/metrics/readiness`, next to "Coverage by repo". One row per repo, highest level first, with the level as a bar on a fixed 0 to 5 scale (a Level 0 repo has an empty bar), an arrow showing the level change over the selected date range (1D, 7D, 30D or 90D; changing the range refetches with the matching `changeWindowDays`), and a "stale" marker when the repo was not scored in 7 days, or a "rescore pending" marker (`rescorePending`) when its latest snapshot is from an older catalogue version (`catalogueVersion`) and it is awaiting a re-score; the response's `rescorePendingCount` totals those repos. A repo with no owning system cron enabled for it is not listed. Expanding a repo shows one row per owning cron with its level and exactly one status, each a link: Passing (nothing failing at the cron's next level; links to the docs for that level), In progress (failing with open agent tasks; links to the cron's session for the repo), Waiting on you (failing with a blocked or human-needed task; links to that session), Not started (failing with no task; links to the docs for the failing level) and Cron off (the cron is disabled or the repo is outside its scope; links to that cron on the system-crons page with `?cron=<id>`). For an admin viewer a cron-off row reads "Enable {cron}" or "Add this repo to {cron}"; for others it reads "{cron} is not enabled for this repo; ask an admin"; with no admin base URL configured it is text only. The status is derived in the client script from the summary's per-cron inputs. Each cron-by-level cell is a keyboard-reachable button that opens a popover (Escape or an outside click dismisses it and returns focus to the cell) with that cron's description for the level from `/metrics/readiness/catalogue` and a "Learn more" link to the matching `<cron-id>-level-<n>` anchor on the public system-crons docs page; a Level 0 cell describes Level 1. If the catalogue cannot be loaded the cells stay plain text and the rest of the section is unaffected. Each expanded repo also has a collapsed "Details" table with the column "What's holding this repo back": the check titles and reasons for the checks blocking the repo's next level, a "Show all" control for every failing check, and "All checks passing" when none fail. Above the list a strip of weekly trend chips (one per `trend` week with repos, `YYYY-MM-DD NN%`) is shown and hidden when there are none; a week whose snapshots span older catalogue versions (`catalogueChange`, with `catalogueVersions`) adds a "catalogue change (v2)" label because its percentage is not comparable. The page shows no percentage headline, trend chart, task lists or statistics (the API fields remain). When no repo is listed, the section shows an empty state explaining that a repo starts reporting once the agent-readiness cron has scored it. The section is authenticated-only and is omitted from the public read-only dashboard (the page does not fetch `/metrics/readiness` there). This replaces a separate admin readiness page.

- **"System crons"** (SCM-8.4) — reads `/metrics/system-crons`. One row per registered system cron per account with: Fired (times the cron fired in the range) and Tasks created (tasks the cron created in the range), then the bucket counts from that endpoint: Shipped, Stuck, Failed, Follow-ons (created / shipped), and Other (no-op, in flight, pending). The final Outcome column is a single bar splitting the cron's tasks into Shipped, In flight, Stuck, Failed, No-op and Pending segments (widths from the bucket counts, each segment labelled with its count in a legend beside the bar). Each count links to the admin Tasks table filtered by that count's `filter` params (`owner=all`, `view=table`), made absolute with `METRICS_ADMIN_APP_URL` when set. When the rows span more than one account, each row's name carries its account in parentheses; with a single account it is omitted. The header badge shows the repo count and the `generatedAt` "as of" time. When no crons are registered, the section shows an empty state. The section is authenticated-only and is omitted from the public read-only dashboard (the page does not fetch `/metrics/system-crons` there).

**Light and dark theme.** The dashboard (authenticated and public) has a "Dark mode" toggle in the page controls. With no saved choice it follows the system `prefers-color-scheme` setting, and keeps following it as that changes; clicking the toggle saves the choice in `localStorage` under `shipwright-theme`. An inline script in `<head>` sets `data-theme` on `<html>` before first paint, `styles.css` holds both palettes (`:root` and `:root[data-theme="dark"]`, mirrored in `brand/tokens.json` as `color` and `colorDark`), and charts read their legend, tick and grid colours from those variables. The theme is site-wide: the choice is one `localStorage` value shared by every page on the origin. Once the pinned agent platform ships the toolbar toggle (`#vos-theme-toggle`) and the `--vos-*` theme variables, the dashboard hides its own button, lets the toolbar own the choice, and re-colours its charts on the toolbar's `vos-theme-change` event. The Shipwright admin pages (Tasks, Sessions, PRs, Queue & Activity) take their colours from `var(--vos-*, <light fallback>)`, so they render exactly as before on an older platform and follow the theme on a newer one. Until then the dashboard restyles the toolbar in dark itself.

### Quality tab switch

`SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED` (`true` or `1` is on; anything else, including unset, is off) turns the Quality tab on. It is read once at startup and reaches the app as `MetricsDeps.qualityTabEnabled` (and the same argument of `createPublicMetricsApp`); the chart sets it from `metrics.qualityTab.enabled`. It does not affect recording.

- **Off (default):** `/dashboard?tab=quality` returns 200 and renders Operations with no tab bar, and every Quality route (`/metrics/quality/*`, `/metrics/export/quality/*`) answers 404 to an authenticated caller (an unauthenticated caller gets the usual 401 first).
- **On:** the dashboard shows a tab bar with exactly two links, Operations and Quality (links keep `range` and `account`). The page renders only the active tab: `?tab=quality` renders the Quality container with none of the Operations sections, and `app.js` (which reads `window.__ACTIVE_TAB__`) makes no `/metrics/summary` or `/metrics/trends` request there. The Quality tab holds Pipeline Quality, the feature table and the trends chart (see "Quality sections" below); Operations never renders them, switch on or off. `GET /metrics/quality/status` returns `{ "enabled": true }` and is covered by the route authentication sweep.
- **Public dashboard:** never shows a tab bar. With the switch off its headline row has two tiles (Tasks Completed, Shipwright PRs Merged) and the page has none of the quality sections. With it on, the headline has four tiles (adding CI First-Pass Rate and Clean first review) and the page also shows Pipeline Quality, the feature table and the trends chart for its one repo.

### Quality sections

Pipeline Quality, the feature table ("Feature Breakdown") and the Trends chart live on the Quality tab, not on Operations. They render on the signed-in Quality tab and on the public dashboard only when `SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED` is on; Operations never renders them, so a deployment with the switch off shows no quality figure anywhere.

- **Pipeline Quality** keeps only detail the perfect-PR section does not state: **CI Fix Attempts** (`avgFixAttempts`), **Simplify Fixes** (`simplifyTotalFixes` and its five categories) and **PR Commits** (commits per PR from `/metrics/merged-prs`). It shows no clean-first-review rate and no CI first-pass rate or count; those two figures are only on the public headline row (switch on).
- **Feature Breakdown** reads `/metrics/features`; **Trends** reads `/metrics/trends`.
- **Perfect PR** (signed-in Quality tab only, first section) reads `/metrics/quality/perfect-pr`: the headline as `perfect/final` (for example `6/10 (60%)`), the three parts (commits, CI, review) each as passed out of known with `unknown` in its own column, the blank-verdict and closed-without-merge counts, and the strict 30-day figure as known-perfect out of known with a "Not yet known" note (PRs whose 30 days have not elapsed are left out). The weekly trend is an inline SVG with two series told apart without colour (solid line with circles for Perfect, dashed line with squares for Missed, each directly labelled at its end), palette colours only, and a collapsible "Weekly data" table listing every value. Release markers are drawn only for releases inside the plotted weeks; an empty `releases` list draws none and raises no error, and no weeks shows an empty state. A failed read shows "Perfect PR: not available." with a Retry button and the rest of the tab is unaffected.
- **Stage by stage** (signed-in Quality tab only; authenticated route) reads `/metrics/quality/stages` and renders six cards: PRD, plan session, dev task, review, patch and ship. Every number has a tooltip stating what is counted and, for a ratio, its numerator and denominator; ratios read like `5/10 (50%)`. A number the API returns as `null` reads "not available" while the rest of the card renders; a failed fetch shows "Stage by stage is not available." with a Retry button.
- **Reviewers** (signed-in Quality tab only; the route is authenticated-only, so the public page never shows it) reads `/metrics/quality/reviewers`: one row per reviewer type with findings per pass, share upheld as `survived/returned` (for example `7/10`), caught alone, also raised by another, and a Ran when configured column that always reads "not available". Findings per pass and share upheld also read "not available" when the API returns `null` (a reviewer that returned nothing). An empty range shows an empty state; a failed fetch shows "Reviewers: not available." with a Retry button and leaves the rest of the tab intact. Its header carries an **Export CSV** button for `/metrics/export/quality/reviewers`, one line per finding.
- **Adherence** (signed-in Quality tab only; authenticated route) reads `/metrics/quality/adherence` and renders one block per command (Dev task, Review, Patch). Each block has a headline `rate` of runs that followed every measured required step, out of runs judged, and a table with one row per step: its title, proof kind, and followed / skipped / unmeasured counts. A skipped count above zero also shows its split, for example `3 (2 with reason, 1 no reason: 1 gave none, 0 nothing recorded)`; the part after the colon splits "no reason" into runs that gave none and runs with nothing recorded, and appears only when that count is above zero. An admin service without that second split shows `3 (2 with reason, 1 no reason)`, and one that sends no split at all shows the bare count. A reason the run stated itself counts as "with reason". A short line (`N runs not judged: run did not finish, or the reviewer list at the time is not known`) appears when `notJudgedRuns` is above zero, and nothing at zero. A note appears when some runs in the range were scored without their task details. A command with no runs reads "No runs in this range". A failed read shows "Adherence: not available." and the rest of the tab is unaffected. The section sits after Reviewers and before Back to the plan, and the public page never shows it.
- **Back to the plan** reads `/metrics/quality/plan` and renders four tables: by planned complexity, by starting point, by planned model (a group with no value reads "None set") and plans that miss most (plans with ten or more tasks, worst share perfect first). The plans table has an **Edited after planning** column that shows `edited/tasks` for each plan, or "not available" when the task store has no summary for it. Every rate shows its numerator and denominator (for example `5/10 (50%)`; no known verdicts reads `0/0`), and a plan with no stamp is labelled "unstamped" with `--` for the stamp fields. It is a staged section on the signed-in Quality tab only (the route is authenticated only). If the read fails the section shows "Back to the plan is not available." with a Retry button and the rest of the tab is unaffected.
- The feature table and the commits-per-PR stats are fetched by their staged sections. The Quality tab makes no `/metrics/summary` or `/metrics/trends` request at first paint. Pipeline Quality's CI fix attempts and simplify figures read the existing `/metrics/summary` route, and Trends reads the existing `/metrics/trends` route, each once, only when its section is scrolled into view (no one-viewport lookahead). The Quality Trends chart draws only the quality series (CI first pass, Clean first review, Simplify fixes); the throughput series stay on Operations. With no data in range the figures show `--` and the chart its empty state. The public page (switch on) fills the same sections from its start-up `/public/metrics/summary` and `/public/metrics/trends` reads, so it adds no lazy request.

### Operations tab: sections and definitions

The Operations tab (authenticated only) shows these sections in order. Each count or figure below is defined by the `/metrics/summary` field named beside it.

| Section | What it shows | Definition |
|---|---|---|
| Headline row | Four tiles. **Shipwright PRs Merged** (`shipwrightPrsMerged`, with `shipwrightPrsMerged7d` beneath, which always covers the last 7 days whatever range is selected); **Tasks Completed** (`tasksCompleted`: tasks that reached `merged`, `done`, `deployed` or `released` in the range); **Created by system crons** (`cronTasksCreated`, with `cronTasksShipped` that shipped a PR; equals the system-crons table sum); **Shipwright share** (`shipwrightShare` = `shipwrightPrsMerged` / `mergedPrsTotal` as a percentage; no value when no PR merged in range) | Operator-only; the public headline is a different four tiles |
| Speed and waiting row | Three tiles, described below | `avgCycleTimeHours`, `avgMergeToDeployedHours` with `mergeToDeployedTasks`, `waitingOnPersonCount` |
| Merged PRs by repo | Stacked bar by origin and a trend line | Merged PRs in range |
| Coverage by repo | Table and trend chart; above it the no-coverage line | `noCoverageRepos`: repos that merged PRs in range and have no coverage snapshot; the line is hidden when there are none |
| Readiness by repo | Level bars, level change, per-cron status | `/metrics/readiness` |
| System crons | Fired and Tasks created columns, bucket counts, and the Outcome bar | `/metrics/system-crons` buckets; the bar splits a cron's tasks into Shipped, In flight, Stuck, Failed, No-op and Pending |
| Efficiency | Cycle time and average estimated hours | `avgCycleTimeHours`, `avgEstimatedHours` |

**Speed and waiting row.** Three tiles, all read from `/metrics/summary`; each has a tooltip stating what is counted:

- **Cycle time**: `avgCycleTimeHours`, the mean hours from task start to merge over tasks completed in the range with a positive duration. It is the same value (one calculation, `avgPositiveCycleHours`) as the Efficiency panel and the trends series.
- **Merge to deployed**: `avgMergeToDeployedHours`, the mean hours from merge to deploy over tasks in the range that have both timestamps, shown with the number of tasks it is based on (`mergeToDeployedTasks`, "based on N tasks"). When no task has both timestamps the tile shows no value (`--`), never `0h`, and says "no tasks with both timestamps".
- **Waiting on a person**: `waitingOnPersonCount`, the tasks waiting on a person right now, linking to the sessions list (`/admin/sessions`, on `METRICS_ADMIN_APP_URL` when set). **Session-scoped limit:** the figure is the count the sessions list shows, so a waiting task with no session is not counted and is not visible on the sessions list. The value always equals the summary field.

The row is authenticated-only. The public surface has no speed row (`waitingOnPersonCount` is `null` there, and `/public/metrics/summary` carries no sessions link). The row is served from the same summary response as the headline, so it adds no request and the page-load budgets (`metrics/e2e/page-load-budget.e2e.ts`) are unchanged.

**CSV exports.** The Operations tab's five exports (`/metrics/export/*`, authenticated only, `404` on the public surface) are listed under the authenticated routes above, with their columns; `/metrics/export/system-crons` uses the same outcome buckets as the Outcome bar.

### `/metrics/system-crons` scope and bucket rules

**Scope and token.** The tile counts system-cron tasks (`source=system-cron`) account-wide, across every repo the account has, using the service's own `METRICS_TASK_STORE_TOKEN`. An agent token would return only its assignee-or-repo slice (see [Agent repo scoping on `GET /tasks`](./task-store-http-service.md#agent-repo-scoping-on-get-tasks)), so counts from an agent's `GET /tasks` will differ from the tile by design. `meta.repoCount` and `meta.accountId` state the scope of each response; quote them with any client-facing number.

**Attribution by account.** Cron tasks are matched to a cron by (`accountId`, `originRef`), never by id alone. The bucket key is the account plus the cron id (`cronBucketKey` in `system-cron-buckets.ts`), the task read for each row is made with that account's `accountId`, and a task stamped with another account never counts toward the row. Each row's `filter` drill-down params include its `accountId`. `accountId` is an additive row field; `meta.accountId` still holds the single account when every row belongs to one, else null.

**Bucket rules.** A task lands in exactly one bucket, derived from task status and the linked PR's state only (`metrics/src/lib/system-cron-buckets.ts`). The PR's age is measured from when it was opened on GitHub: its `prCreatedAt`, falling back to the task-store record's `createdAt` when `prCreatedAt` is unknown. First match wins:

| Order | Bucket | Condition |
|---|---|---|
| 1 | `shipped` | PR merged, or task `merged` / `deployed` / `released` |
| 2 | `failed` | task `cancelled` |
| 3 | `stuck` | task `blocked`, or PR open for 24h or more |
| 4 | `inFlight` | PR open for under 24h |
| 5 | `noOp` | task `done` with no PR |
| 6 | `pending` | everything else |

**Known limits.**

- Buckets ignore PR size and outcome, so a trivial PR (a one-line or version-bump change) counts as `shipped` like any other.
- `followOn.created` / `followOn.shipped` count tasks with `originKind=cron` and the same `originRef` whose `source` is not `system-cron`. They are computed per cron and per date range: a follow-on created outside the selected range is not counted, and the same follow-on appears under only the cron that filed it.
- Tasks filed before the `20261118000000_backfill_system_cron_origin` migration are matched by task-id prefix; other pre-origin rows have no `originKind` and are never counted as follow-ons.

### Origin classification rules

`PullRequest.origin` is derived by precedence (first match wins). `deriveOrigin()` (task-store, `/prs/claim`) is the source of truth for the table below; `classifyPrOrigin()` (agent, `agent/src/coding/pr-census.ts`, the POM-4.1 census sweep) mirrors the same eight steps (POF-1.2), with the census sweep supplying `is_bot` and label data from `gh pr list --json`:

| Order | Condition | Origin |
|---|---|---|
| 1 | A task-store `Task` row links `(repo, pr)`, or the PR carries a Shipwright label (`hasShipwrightLabel`, POF-1.1) | `shipwright` |
| 2 | `authorIsBot` is true (POF-1.1) and `authorLogin` matches a known Renovate/Dependabot identity, any spelling (e.g. `renovate[bot]` or gh's normalized `app/renovate`) | `dependency_bot` |
| 3 | `authorIsBot` is true (POF-1.1), any other bot identity | `ci` |
| 4 | The PR carries an automated-run label (`hasAutomatedLabel`, POF-1.1) | `ci` |
| 5 | `authorLogin` is `github-actions[bot]`, or `headRef` matches `chore/(chart\|plugin-version)-v*` | `ci` |
| 6 | `authorLogin` is `renovate[bot]` or `dependabot[bot]` | `dependency_bot` |
| 7 | `authorLogin` is any other non-empty string | `human` |
| 8 | No `authorLogin` and no task-row/label match | `unknown` |

Steps 2–4 exist because `gh pr list --json author` normalizes bot authors to `app/<slug>` (e.g. `app/renovate`) while separately reporting `is_bot: true` — the literal login-string checks in steps 5–6 can never match what `gh` actually sends for a bot author, so those steps remain as fallback disambiguation for callers that don't supply the newer signals (e.g. legacy callers).

A task-row match (or Shipwright label) always wins, even over a bot-looking `authorLogin`. **Historical-accuracy caveat (closed, POF-3.1):** `deploy.md`'s canary-revert PR never transitions a task to `pr_open` and never calls `/prs/claim`, so it has no task row and no bot/label signal for the precedence rules above to key off of. Step 6 closes this gap directly: immediately after `gh pr create` succeeds, it calls `POST /prs/census` with `origin: "shipwright"` and `state: "open"` for the revert PR, using the same task-store credentials Step 6 already holds. First-write-wins semantics on `origin` mean this stamp survives any later reconciler/census-sweep pass, so the revert PR is classified `shipwright` correctly once merged rather than falling through to the `human` heuristic. PRs that merged before origin-tracking was deployed (POM-1.1/1.2, deployed 2026-09-16) can still be backfilled via POB-1.1's one-time `agent/scripts/backfill-pr-origin.ts` script; without running the backfill, such PRs remain `origin=null` (`unknown`).

### Deferred server-side aggregates

The metrics aggregates (perfect-PR headline and parts, cycle times, merged-PR roll-ups) are computed in this service from rows the task store filters and pages; moving them into the store is deferred. The store owns only the verdict-anchor filter (`GET /prs?verdictFrom=&verdictTo=`). Revisit when any one of these holds:

- Dashboard reads are slow, or a read reaches the 10,000-iteration page guard in `metrics/src/lib/task-store-client.ts`.
- Two services report different numbers for the same figure. (The verdict anchor exists twice, in the store and in `qualityPrAnchor`; see [architecture.md](./architecture.md).)
- Admin or the MCP server want cycle times without recomputing them.

### Utility routes

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Liveness check — `{ status: "ok" }`, **no auth**. |
| GET | `/openapi.json` | OpenAPI 3.1 document for the service. |

## Staged section loading

The dashboard (authenticated `/dashboard` and public `/public/dashboard`) does
not fetch every panel up front. Two things load on page load and again on every
refresh and range change: the **summary** (KPI cards, and the Efficiency panel, plus Pipeline Quality
where it is on the page, derived from it) and **trends**. Every other section is
staged through the `SECTION_REGISTRY` in `metrics/src/dashboard/app.js`:

| Section | Endpoint |
|---|---|
| Merged PRs by repo (also feeds the commits-per-PR stats in Pipeline Quality where both are on the page) | `merged-prs` |
| Pipeline Quality commits per PR on the Quality tab (no Merged PRs section there) | `merged-prs` |
| Pipeline Quality CI fix attempts and simplify figures, and the Trends chart, on the Quality tab only (scrolled into view, no lookahead) | `summary`, `trends` |
| Coverage by repo, Readiness by repo, System crons (authenticated only) | `coverage`, `readiness`, `system-crons` |
| Feature breakdown (Quality tab, and the public page with the switch on) | `features` |
| Perfect PR section (signed-in Quality tab only, first section) | `quality/perfect-pr` |
| Stage cards (signed-in Quality tab only) | `quality/stages` |
| Reviewers table (signed-in Quality tab only) | `quality/reviewers` |
| Adherence (signed-in Quality tab only) | `quality/adherence` |
| Back to the plan (Quality tab only, never the public page) | `quality/plan` |

- **First load on proximity.** An `IntersectionObserver` with
  `rootMargin: "100% 0px"` requests a section the first time it is within one
  viewport height of visible, then stops observing it. Until then the section
  shows a "Loading..." placeholder that holds its approximate final height
  (`--section-min-height`), so nothing below it shifts when it fills in.
  Merged PRs sits directly under the KPI cards, so on any normal viewport it is
  within that margin at page load and loads immediately; sections further down
  wait for scrolling.
- **Refresh and range change refetch only loaded sections.** Never-seen
  sections issue no requests; they load with the then-current range when first
  scrolled near.
- **Per-section supervision.** `createSectionLoader` gives each section its own
  `createLoadSupervisor`, so the generation/abort rules of the main load apply
  per section: a response for a superseded range is aborted and discarded.
- **Error isolation and retry.** A failed section (network error, non-2xx, an
  API `error` body, or a throwing renderer) switches only that section to an
  inline error with a **Retry** button; other sections and the summary/trends
  load are unaffected. Retry is a native `<button>`, so it is reachable with Tab
  and operable with Enter/Space.
- Sections have `data-section` and `data-state` (`idle`, `loading`, `loaded`,
  `error`) attributes. A background refresh of a loaded section keeps its
  content visible rather than reverting to the placeholder.

## Auth

### Authenticated routes (`/metrics/*`)

The `/metrics/*` endpoints accept **either** credential:

- **Bearer API key** — tokens parsed from `METRICS_API_KEYS`, a comma-separated `name:token:scope` registry (same format as the admin's `SHIPWRIGHT_ADMIN_API_KEYS`; scope `*` = admin). On a chart deploy it is only set when `metrics.apiKeys.existingSecret` is configured — point it at the Secret the admin reads its registry from so the admin bearer works on both services; unset, only session-cookie access works and bearers get `401`. Scoped tokens (scope `!== "*"`) are rejected with `403` on metrics routes.
- **Session cookie** (`admin_session`) — when `METRICS_REQUIRE_OWNER_ROLE=true` and an accounts client is configured, the caller's role is resolved through `POST /principals/lookup` on that client (lowercase `owner` / `member`) and non-`owner` users get `403`.
- **Account scope** — both credentials are further limited to the accounts the caller may see; see "Account selection" under API Endpoints.

The **dashboard** is protected by the session cookie middleware; an invalid/absent session redirects to `/admin/login`. In offline mode (`METRICS_OFFLINE=true`), session auth is skipped entirely and `/dashboard` is served as "Offline User".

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
| `METRICS_ADMIN_URL` | ✅ (taskstore mode) | `http://localhost:3000` | Shipwright admin service base URL (agent name lookups + cron-run stats). With `METRICS_TASK_STORE_URL` also set to http(s), selects taskstore mode. |
| `METRICS_INTERNAL_API_KEY` | | — | Platform key for the accounts and admin-stats clients. `*` works; `platform.read` is sufficient from platform 1.207.0. See the service key scope note under taskstore mode. |
| `METRICS_DASHBOARD_DEV_AUTH` | | `false` | Bypasses `/dashboard` and `/metrics/*` auth for local dev (no login flow in `task stack`). Must not be enabled in production. |
| `SENTRY_DSN` | | — | Optional Sentry error reporting DSN. When set, the metrics service initializes Sentry and mounts error-capture middleware that reports 5xx and unhandled exceptions. When unset, Sentry is disabled (zero telemetry overhead). Env-var-only (secret). |
| `SENTRY_ENVIRONMENT` | | — | Sentry environment tag (e.g., `production`, `staging`). Defaults to `NODE_ENV` if unset, then `production`. Passed as the `environment` field in Sentry init options. Optional alongside `SENTRY_DSN`. |
| `METRICS_ADMIN_APP_URL` | | — | Base URL of the admin console used to make the dashboard toolbar's Agents/Tasks/PRs links absolute when it runs on a different origin (local `task stack`); falls back to same-origin relative links when unset. |
| `SHIPWRIGHT_METRICS_PUBLIC_MODE` | | `false` | When `true` or `1`, mounts the unauthenticated, repo-scoped `/public/*` surface alongside the authenticated routes. Requires `SHIPWRIGHT_METRICS_PUBLIC_REPO`. |
| `SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED` | | `false` | When `true` or `1`, the signed-in dashboard offers the Quality tab and serves the Quality routes; otherwise they answer 404. See "Quality tab switch". |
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
| `metrics/src/providers/task-store-recorded.ts` | `RecordedTaskStoreClient` + `RecordedAdminMetricsClient` — replay cassette data offline; back the fixtures provider and integration tests. Also includes faulting doubles (`FaultingCronAdminMetricsClient`, `FaultingChatAdminMetricsClient`, `FaultingBothAdminMetricsClient`) for testing graceful degradation when admin stats endpoints fail. |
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

## Testing

Unit + integration + smoke layers (`cd metrics && bun test`). Integration tests for the task-store backend inject `RecordedTaskStoreClient` + `RecordedAdminMetricsClient` doubles (from `metrics/src/providers/task-store-recorded.ts`) over canned cassettes and a fixed clock — pre-recorded sample results, no network calls; smoke tests drive the Hono app via `app.request()`. The suite stays fully offline with no external service URLs configured.

The dashboard client (`metrics/src/dashboard/app.js`) is a plain browser `<script>` (not an ES module) that largely handles DOM manipulation and chart rendering — untestable in-process without browser globals. Its pure logic (`fetchConcurrent`, and the Back to the plan rate and row helpers `fmtPlanRate`, `buildPlanOutcomeRows` and `buildPlanRows`) is extracted and unit-tested via a test-only export (`metrics/src/dashboard/app.unit.test.js`), while the bulk of `app.js` remains excluded from coverage as its code paths require a real browser. E2E Playwright tests cover the full dashboard UI (`metrics/e2e/dashboard.e2e.ts`).

E2E layer (`task e2e` → `cd metrics && bunx playwright test`): Playwright Chromium headless tests against a real running Bun server (`metrics/e2e/test-server.ts`). Session cookies are signed with a pinned test secret (`e2e-test-session-secret-32b`). Test file: `metrics/e2e/dashboard.e2e.ts`. Config: `metrics/playwright.config.ts`.

See [testing.md](./testing.md).

## See also

- [architecture.md](./architecture.md) — where the metrics service sits in the A→B→C→D design.
