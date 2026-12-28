# Pre-ship checks (Step 8)

Mechanics for `skills/dev-task/SKILL.md`.

## No scheduled wakeups
Run long commands synchronously (chain Bash calls, or poll via {% include monitor %} in-session). A session that ends stops heartbeating;
past the ~65-minute TTL (`DEFAULT_CLAIM_TTL_MS`) the `StaleClaimReaper` resets the task and the next cron re-bootstraps with
no memory (AGH-1.1 incident: a wakeup failed silently after local tests and left a green PR unrecorded).

## Running and recording
Checks: install (derive per ecosystem, no cached command), lint, typecheck, test, each entry of `tests`. Use Bash
`timeout: 600000`; over 10 minutes → skip locally and rely on CI. Record every outcome, passes included:
```bash
curl -sf -X POST -H "$AUTH" -H "Content-Type: application/json" "$SHIPWRIGHT_TASK_STORE_URL/verification-checks" \
  -d '{"taskId":"{id}","repo":"'"$GH_REPO"'","checkName":"{checkName}","status":"{status}"}' >/dev/null 2>&1 || echo "⚠ POST failed — continuing"
```
`status` ∈ ran_passed, ran_failed, skipped, timed_out. `reasonCategory` only with skipped/timed_out: check_timeout,
install_timeout, resource_limit, missing_tool, missing_secret, missing_dependency, not_configured, learned_skip
(also takes `learnedFromCategory`). Failures caused by the environment (not the code) are `skipped` with the matching
category; if unsure, `ran_failed`.

## Learned skip
`GET /verification-checks?repo=$GH_REPO&checkName={name}&limit=2` (newest first). Both skipped/timed_out → skip locally,
record `skipped` + `learned_skip` + `learnedFromCategory` from the newest row.

## Scoped lint
If `lintScoped` is cached, use it: substitute `{base}`/`{head}` with `main`/`HEAD`, or `{changed files}` with
`git diff --name-only main...HEAD` filtered to linter extensions and existing paths. Empty list → skip lint and record
`skipped`/`not_configured`. Absent → full lint. Report `Lint: scoped (...)` or `Lint: full (...)`.

## Environment integration
Check `checkName` `environment-integration`. Fail soft: every outcome is recorded and the check never blocks Step 9. Helpers:
`bun run "{% plugin_root %}/scripts/environment-check.ts"` (`detect`, `db-name <taskId>`, `task-url <db>`,
`create-db <db>`, `drop-db <db>`, `outcome <outcome>`). Everything uses bun only: never rely on `psql`, `pg_isready`
or `redis-cli` being installed. The DB commands read `DATABASE_URL` and print no connection string.
Learned skip (above) applies unchanged.
1. `detect` reads the injected `<SERVICE>_HOST`/`_PORT`, `DATABASE_URL`, `REDIS_URL`. None → `no_services`. No integration
   test layer in `tests` / the repo, or the tests need variables `DATABASE_URL` does not cover and the repo documents no
   way to supply them → `no_integration_layer`.
2. Wait for readiness, bounded (60 s total, poll every 2 s, e.g. a TCP connect to host:port with bun, or a
   retried `create-db` attempt; never `pg_isready`/`redis-cli`). Not ready → `not_ready`. A required credential absent (e.g. host set but no `DATABASE_URL` password) →
   `missing_credential`.
3. Create the task-scoped database named by `db-name {taskId}` on the `DATABASE_URL` server and point the layer at it.
   `task-url` builds the task URL with `new URL()`, so the query string (`?sslmode=...`) survives and a URL with no
   database path works. Run the whole snippet in ONE Bash call (Bash `timeout: 600000`) so the EXIT trap fires when
   that shell exits. Register the drop first so it runs on every path, including when tests fail or time out.
   **Contract:** `DATABASE_URL` points at an empty scratch database on a server where databases can be created (the
   task-scoped database above). `<integration command>` is the command the target repo documents for this contract (its
   {% context_file %} or docs); if the repo documents none, its normal integration command (the `tests` integration layer):
```bash
H="{% plugin_root %}/scripts/environment-check.ts"
DB=$(bun run "$H" db-name "{id}"); TASK_URL=$(bun run "$H" task-url "$DB")
trap 'bun run "$H" drop-db "$DB" >/dev/null 2>&1' EXIT   # DROP DATABASE IF EXISTS ... WITH (FORCE)
if ! bun run "$H" create-db "$DB" >/dev/null; then OUTCOME=create_failed
else
  DATABASE_URL="$TASK_URL" timeout 540 <integration command>; rc=$?
  case $rc in 0) OUTCOME=passed ;; 124) OUTCOME=over_budget ;; *) OUTCOME=failed ;; esac
fi
echo "OUTCOME=$OUTCOME"
```
   The 540 s budget stays under the 600 s Bash cap so `timeout` (exit 124) fires first and the drop still runs.
4. Record via `outcome <outcome>` using the Running and recording POST. `passed` → `ran_passed`; tests failed →
   `ran_failed`; `no_services` / `no_integration_layer` (including the undocumented-variables case in step 1) → `skipped` + `not_configured`; `not_ready` /
   `create_failed` (CREATE DATABASE refused: permissions, name collision) → `skipped` + `missing_dependency`;
   `over_budget` (`timeout` exit 124) → `timed_out` + `check_timeout`; `missing_credential` → `skipped` +
   `missing_secret`. A `ran_failed` never carries a `reasonCategory` (the server rejects it).

## Coverage
Run changed packages with coverage; report a table; threshold from planning Project Metadata (default 90%). Below
threshold → warn and proceed. Record `coverage_before` (null if unavailable), `coverage_after` (lowest package),
`coverage_delta`. Never silently skip measurement.
