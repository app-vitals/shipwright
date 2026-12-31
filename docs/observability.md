# Observability

> Coding half. The platform half is the vendored snapshot [`docs/platform/observability.md`](./platform/observability.md), sourced from `app-vitals/agent`.

> Optional Sentry error/log reporting, wired identically across the admin, metrics, task-store, and agent services via the shared `@app-vitals/agent-lib/sentry` helper.

Everything below this line through [Configuration reference](#configuration-reference) covers the **write side**: services reporting their own errors/logs into Sentry via the SDK. See [Read side](#read-side) for the error-patrol skills, which query the Sentry Issues API in the opposite direction — pulling issues *out* of Sentry to drive automated fixes.

## What is collected

| Data | Captured by Sentry? |
|---|---|
| Caller identity — which admin or agent token triggered an error | Yes |
| Tags (structured key-value metadata: `service`, `agent_id`, `item_type`, `item_id`) | Yes |

### Foreign response-body snippets

The one exception to "response bodies are never attached" is the agent's task-store client (`createTaskStoreClient().query()` in `agent/src/coding/check-helpers.ts`). When a `GET /tasks` call returns a non-ok status, the response body is attached to the thrown `Error`'s message so a task-store 500 (e.g. its database being unreachable) is diagnosable from the Sentry Issue alone, instead of requiring a timestamp-correlated cross-reference against task-store's own events.

Because the body comes from a *different* service, neither scrub hook above protects it: `stripSensitiveHeaders` only touches `event.request.headers`, and `redactSecrets` only masks *this* process's own live `SECRET_ENV_VARS` values by exact string match. Task-store's `onError` returns `{ error: err.message }` verbatim for any unhandled 500, so a dependency error that echoes its own credentials (a Prisma `P1013` connection-string validation error, for example) would otherwise reach Sentry unredacted.

`redactBodySnippet()` closes that gap at the point of capture, before the message is ever constructed:

- URI userinfo credentials (`postgresql://user:pw@host` → `postgresql://[Filtered]@host`)
- Well-known token prefixes (`ghp_`/`github_pat_`/`sk-`/`xox*-`)
- `Authorization`-style scheme values (`Bearer …`, `Basic …`, `token …`)
- Secret-shaped key/value pairs (`password`, `secret`, `token`, `api_key`, `credential`, `private_key`, `authorization`) in JSON, query strings, and env dumps

Redaction runs over a 2000-char window and the result is then truncated to 500 chars, so a secret straddling the truncation boundary is masked in full rather than half-emitted. What survives is the diagnostic remainder: status text, error class, Prisma error code, host and table names.

### Task-store pool observability

The task-store instruments its `pg` pool to diagnose pool starvation (Sentry SENTRY-5T). It is observability only — pool size and queries are unchanged.

- **Route context** — a middleware records each request's method and matched route pattern, so pool events can be attributed to a route.
- **Connection holds** — a connection held longer than `SHIPWRIGHT_TASK_STORE_POOL_HOLD_THRESHOLD_MS` (default 2000) logs `pg connection held past threshold` with the route, duration, and pool stats. It covers promise-style `pool.connect()` checkouts (transactions; agent-lib's `trackConnectionHold`) and callback-style ones (ordinary single queries through `pg`'s `Pool.query`; `trackCallbackConnectionHold` in `task-store/src/pool-metrics.ts`), each logged once. It does not need Sentry.
- **Pool monitor** — every `SHIPWRIGHT_TASK_STORE_POOL_MONITOR_INTERVAL_MS` (default 30000) the pool is checked and `pg pool has waiting clients` is logged when `waiting > 0`. It is stopped on graceful shutdown.
- **Sentry** — when an unhandled error is a pool timeout (Prisma `P2028`, `Unable to start a transaction`, or a pg connection timeout), the captured event carries a `pg_pool` context (total/idle/waiting/max and route) and `route` / `server_name` tags. Other errors are captured unchanged.
- **Pool metrics** (`task-store/src/pool-metrics.ts`) — when Sentry is configured (`SENTRY_DSN`), the pool emits `pg_pool_total`, `pg_pool_idle` and `pg_pool_waiting` gauges every `SHIPWRIGHT_TASK_STORE_POOL_SAMPLE_INTERVAL_MS`, a `pg_acquire_ms` distribution per acquire (tagged with route and whether the acquire dialed a new client), and `pg_pool_connect` / `pg_pool_remove` counters. The `pg_pool` Sentry context also carries the last acquire latency and remove count.
- **Slow acquires** — an acquire slower than `SHIPWRIGHT_TASK_STORE_POOL_SLOW_ACQUIRE_MS` logs a `pg_pool_slow_acquire` JSON warning with the route, acquire time, threshold and pool stats. Like the metrics above, this is only active when Sentry is configured.
- **Event-loop lag** (`task-store/src/event-loop-lag.ts`) — when Sentry is configured, an `event_loop_lag_ms` gauge is emitted every `SHIPWRIGHT_TASK_STORE_EVENT_LOOP_LAG_INTERVAL_MS` (default 5000), measured as timer drift. A sample above `SHIPWRIGHT_TASK_STORE_EVENT_LOOP_LAG_WARN_MS` (default 500) logs an `event_loop_lag` JSON warning with the lag and threshold.
- **Request duration** — when Sentry is configured, every request emits an `http_request_ms` distribution tagged with `route` (the matched route pattern, or `unmatched`), `method` and `status_class` (`2xx`, `4xx`, ...), so a stall can be attributed to a route.
- **`GET /tasks` callers and query shape** — on `GET /tasks`, `http_request_ms` also carries:
  - `caller_type` — `admin`, `agent`, or `anonymous` (authentication failed).
  - `agent_id` — agent tokens only.
  - `limit` — the requested page size; `unset` when absent, zero or non-numeric, `invalid` when negative, `>1000` above 1000.
  - `fields` — whether a `fields` projection was requested.
  - `filters` — the sorted, comma-joined names of the filter parameters sent (`none` when there are none). Only names the query schema declares are recorded (`limit`, `cursor`, `sort` and `fields` are not filters); values and tokens never are.

The hold and monitor thresholds are documented in [`docs/configuration-agent.md`](./configuration-agent.md#metrics--admin--chat--task-store-services), as are the sample interval, slow-acquire threshold and event-loop lag settings. The shared helpers live in `@app-vitals/agent-lib/pool-observability`; the task-store pool module is `task-store/src/pool-metrics.ts`.

`GET /tasks` runs its page query and its count in parallel, outside a transaction, so it waits for a pool connection like any single query instead of failing at Prisma's 2000ms transaction `maxWait`. `total` can be off by a write that lands between the two.

### Pool starvation diagnostics (admin)

The admin service instruments its own `pg.Pool` (separate from task-store's) using `@app-vitals/agent-lib/pool-observability`. This is observability only: pool size and queries are unchanged.

- **Route context** — a middleware records the HTTP method and matched route pattern for each request.
- **Hold tracking** — `pool.connect()` is wrapped so a connection held longer than `SHIPWRIGHT_ADMIN_POOL_HOLD_THRESHOLD_MS` (default 2000) logs `pg connection held past threshold` with the route, `heldMs`, and pool stats.
- **Monitor** — every `SHIPWRIGHT_ADMIN_POOL_MONITOR_INTERVAL_MS` (default 30000) it logs `pg pool has waiting clients` while any client is queued. It is stopped during graceful shutdown.
- **Sentry** — when an unhandled error captured by the admin API is a pool timeout (Prisma `P2028`, "Unable to start a transaction", or a pg connection timeout), the event carries a `pg_pool` context (`total`, `idle`, `waiting`, `max`, `route`) and `route` / `server_name` tags. Other errors are captured unchanged.

### System-cron blocked captures

When a command dispatch leaves a system-cron scan task `blocked`, the agent captures an exception to Sentry as `SystemCronBlockedError` (`agent/src/coding/system-cron-failure-reporter.ts`, run by the loop orchestrator after each command dispatch). The message names the cron and repo and carries the block reason, secret-scrubbed and cut to 300 characters. The fingerprint is per cron and repo (`system-cron-blocked`, cron id, lowercase `org/repo`), so repeated failures of one patrol group into one issue. Nothing is captured when Sentry is not configured, and the check never fails a dispatch. The same blocked tasks drive the failing-repo status on the admin system-crons page (see [agent-web-ui.md](./agent-web-ui.md)).

## Read side

Where the sections above cover services *reporting* their own errors into Sentry (the write side), the **error-patrol** subsystem reads *out* of Sentry's Issues API (or Datadog Error Tracking) to drive automated triage, fixing, and resolution. It's a separate credential pair — `SENTRY_ORG` / `SENTRY_AUTH_TOKEN` — from the write-side `SENTRY_DSN`, and the two are independent: a service can report to Sentry without error-patrol configured, and vice versa.

### Credentials

| Var | Purpose |
|---|---|
| `SENTRY_ORG` | Sentry organization slug (e.g. `acme-corp`), used to build every Issues API URL (`/api/0/organizations/{org}/...`). |
| `SENTRY_AUTH_TOKEN` | Bearer token sent as `Authorization: Bearer $SENTRY_AUTH_TOKEN` on every read-side request. Needs `event:read` scope for the GET endpoints below, and `event:write` scope for error-resolve's mutating PUT. |
| `SENTRY_BASE_URL` | Optional. Base URL of the Sentry-compatible API; defaults to `https://sentry.io`. Set for self-hosted Sentry or GlitchTip. |

Both are env-var-only secrets — see the [Plugin Config](./configuration.md#plugin-config) table in `docs/configuration.md` for the full reference row. Unlike the write-side `SENTRY_DSN` (per-service, optional, silently inert when unset), these two gate whether the read-side skills run at all: each skill checks for both at its first step and exits early (without writing files or mutating the ledger) if either is missing.

### Datadog provider

Error-patrol can read from Datadog Error Tracking instead of Sentry. The provider is chosen by which credentials are present (`selectProvider` in `plugins/shipwright/scripts/error-patrol/provider.ts`): when both `SENTRY_ORG` and `SENTRY_AUTH_TOKEN` are set, Sentry wins; otherwise, when both `DD_API_KEY` and `DD_APP_KEY` are set, Datadog is used. With neither pair set the skills print the skip message and exit without recording anything.

| Var | Purpose |
|---|---|
| `DD_API_KEY` | Datadog API key, sent as the `DD-API-KEY` header. Required. |
| `DD_APP_KEY` | Datadog Application Key, sent as the `DD-APPLICATION-KEY` header. Required. Needs the `error_tracking_read` scope for error-scan and error-fix, and `error_tracking_write` for error-resolve. |
| `DD_SITE` | Optional Datadog site, e.g. `datadoghq.eu` or `us5.datadoghq.com`; defaults to `datadoghq.com`. A leading `api.` or `app.` is stripped. |

All three are env-var-only secrets (keys are never logged). The provider calls `POST /api/v2/error-tracking/issues/search` (issues in state `OPEN` or `ACKNOWLEDGED`, looking back 30 days), `GET /api/v2/error-tracking/issues/{id}` and `PUT /api/v2/error-tracking/issues/{id}/state` on `api.{DD_SITE}`.

**Service-to-repo mapping.** The Datadog `service` tag on each issue plays the role of a Sentry project: error-scan collects the distinct service values and maps each to the `--repo` checkout by finding the quoted service name in code next to a `datadog`/`dd-trace` reference and a `service` key. Services with no confident hit are unmapped: counted in the run metrics and given no task.

### When an error is filed and closed

The rules live in `plugins/shipwright/scripts/error-patrol/repo-filter.ts` and `quiet-close.ts`, and work the same for every provider with no provider setting.

- **Held.** An error whose first and last events are less than 24 hours apart is recorded as `tracking`: nothing is filed and it is not untriaged. It becomes `open` once it is seen at least a day after it first appeared.
- **Not held** when it affects 10 or more users (where the provider reports users), when the agent judges it serious (lost or corrupted data, a security problem, or a failed payment), or when its dates cannot be read. An error that returns after being resolved is opened right away. The reason is recorded in the finding's `detail.openedReason`.
- **Not ours to fix.** Before routing, error-fix decides who can fix each error. One only the account owner can fix (a rejected login, an expired subscription, a missing or wrong setting), or an outside failure our code handles well, gets no task: `cli.ts hold` records it as `tracking` with the reason (`detail.heldReason` `owner` or `outside`, `detail.heldBecause`) and the agent and account when the error carries them. The scan keeps it held, and opens an owner's error again once it affects 10 or more users or the same `detail.errorKey` is held for 10 or more separate accounts (`many_accounts`: a product problem, filed once), and either kind when its culprit changes (`moved`). When it is unclear who can fix an error, a task is filed.
- **Went quiet.** An error with no new event for 14 days and no active task is resolved in the provider and recorded with `detail.closedAs: "went_quiet"`, never as fixed. This is the one exception to resolving only after a deployed fix. An error the provider listing does not hold is never closed this way, a failed provider call leaves the record open, and a run closes at most 20. The close clears the finding's link to a cancelled or missing task. The provider reopens an error that returns, the next scan opens it, and error-fix files it, as `error-{issue id}-r2` (then `-r3`, ...) when the store still holds an earlier task for it. Datadog lists only the last 30 days, so an error quiet for longer than that is not closed in Datadog.

`--dry-run` on error-scan lists what would be held; on error-resolve it lists what would be closed. Neither changes anything.

### Skills and scripts

Three surfaces read from Sentry, each with a distinct role in the error-patrol pipeline:

- **`error-scan`** (`plugins/shipwright/skills/error-scan/SKILL.md`) — enumerates Sentry projects (`GET /organizations/{org}/projects/`) and unresolved issues (`GET /organizations/{org}/issues/?query=is:unresolved`), collects each project's `service` tag values (`GET /projects/{org}/{project_slug}/tags/service/values/`), maps each project to this repo by grepping the checkout for those values next to Sentry init calls (unmapped when no confident hit), keeps only issues whose project maps to the required `--repo`, diffs against that repo's PatrolFindings in the task store to find new/regressed issues, and records them with one run (unmapped issues are counted in metrics and get no task). Writes no repo file. The filter is `plugins/shipwright/scripts/error-patrol/repo-filter.ts`. After the provider scan it runs a reliability step (`plugins/shipwright/scripts/reliability/findings.ts`) that reads the services named in the repo's `.shipwright/reliability.yml` and adds one `reliability-` finding per service and signal. Those findings hold structured values only (no log or event text), are not provider issues, and are never closed by the provider diff. Makes no code changes.
- **`error-fix`** (`plugins/shipwright/skills/error-fix/SKILL.md`) — for each issue surfaced by error-scan, fetches full issue detail (`GET /organizations/{org}/issues/{issue_id}/`) and the latest event's stack trace (`GET /organizations/{org}/issues/{issue_id}/events/latest/`) to drive root-cause analysis, then routes each issue auto / review / plan and queues task-store tasks. Every task follows the patrol task standard (acceptance criteria, complexity and model, and a verdict of `real debt`, `false alarm` or `rule weakness`); a `false alarm` or `rule weakness` is filed for a person, never `auto`. Opens no PRs itself.
- **`error-resolve`** (`plugins/shipwright/skills/error-resolve/SKILL.md`) — reads each finding's linked task and its status from the task store and, only once a task reaches `deployed` or `done`, marks the corresponding Sentry issue resolved (`PUT /organizations/{org}/issues/{issue_id}/` with `{"status": "resolved"}`). When the gating task is a cluster survivor, every issue in its `metadata.errorPatrol.memberIssueIds` is resolved (one PUT per id), and only at `deployed`/`done`; the list is computed by `issuesToResolve` in `plugins/shipwright/scripts/error-patrol/cluster.ts`. The one exception is the quiet close [above](#when-an-error-is-filed-and-closed). This is the only read-side surface that mutates Sentry state.

The three skills take a required `--repo`, track issues as PatrolFindings and the project-to-repo mapping in the run's `machineState`, and touch `state/error-patrol-ledger.json` only in error-scan's one-time import. They share the Bearer-token auth pattern; none of them ever log `$SENTRY_AUTH_TOKEN`.
