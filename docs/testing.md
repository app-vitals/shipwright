# Testing

> Shipwright uses a five-layer test model (unit / integration / smoke / e2e / content). Tests land **with** the code, at the correct layer, in the same PR — there are no "add tests later" tasks. This doc is a digest of the authoritative blueprint at [`test-readiness/test-system.md`](./test-readiness/test-system.md).

## Layers

| Layer | Framework | Boundary rule | Suffix |
|---|---|---|---|
| **Unit** | `bun test` | Pure logic — no I/O of any kind (no filesystem, network, or subprocess). | `*.unit.test.ts` |
| **Integration** | `bun test` + injected recorded doubles | Real dependency behavior via recorded fixtures / injected doubles, or real filesystem I/O on committed repo content — exercises the seam without a live external service. Exception: critical infrastructure like containerized browser launches where recorded fixtures would miss runtime-environment issues (e.g., securityContext sandbox compliance). | `*.integration.test.ts` |
| **Smoke** | `bun test` + Hono `app.request()`, or `Bun.serve()` + `fetch()` | HTTP route contracts (status, shape, auth, errors). Prefer in-process `app.request()` (no real socket) for Hono apps; a real `Bun.serve()` boot with live `fetch()` is permitted when there's no in-process request seam (e.g. a bare-`Bun.serve()` server with no Hono app factory). | `*.smoke.test.ts` |
| **E2E** | `@playwright/test` | Full browser-driven flows against a real running server. Marketing site home page (`site/*.spec.ts`); metrics dashboard (`metrics/e2e/*.e2e.ts`); admin UI (`admin/e2e/*.e2e.ts`); a deployed preview stack (`preview/e2e/*.e2e.ts`, run via `task preview:e2e`). | `*.spec.ts` (in `site/`), `*.e2e.ts` (in `metrics/e2e/`, `admin/e2e/`, `preview/e2e/`) |
| **Content** | `bun test` | Markdown/prompt-content-assertion tests — e.g. checking that a command's or skill's Markdown body contains expected sections/instructions/wording. Distinct from unit/integration/smoke: no real I/O boundary, just asserting on static content. | `*.content.test.ts` |

The layer is encoded in the filename suffix. When adding a test, classify in order: no I/O → **unit**; calls an external service → **integration** (inject a recorded double); tests an HTTP route → **smoke** (`app.request()`, or a real `Bun.serve()` boot only if there's no in-process seam); multi-step browser flow → **e2e**; static content assertions → **content**. If none fit, escalate — don't invent a sixth layer.

## Running tests

go-task (`Taskfile.yml`) is the single local entrypoint:

```bash
task setup        # bun install across all workspaces
task ci           # lint → check-strings → typecheck → check-config-docs → check-version-sync → test:coverage → secret-scan (local command; GitHub CI runs different checks)
task test         # bun test (all packages)
task test:coverage  # bun test --coverage --coverage-reporter=lcov, then gate on aggregate 90/89 lines/functions (scripts/check-coverage.ts)
```

Run a single package or file directly:

```bash
cd metrics && bun run test           # one workspace (each package.json's `test` script)
cd agent && bun run test
cd plugins/shipwright && bun run test
bun test path/to/file.test.ts        # one file
bun test '**/*.unit.test.ts'         # one layer, via positional glob
```

> `bun test` has no real `--filter` flag — it is silently ignored and the next word is treated as a path-substring filter, so `bun test --filter agent` would also match `admin/src/agent-*.test.ts`. Run from inside the package or pass positional paths/globs.

The marketing site is **not** part of the root `bun test` scan — run its Playwright suite separately:

```bash
cd site && npm test                  # playwright (*.spec.ts)
```

> `bunfig.toml` excludes `site/**`, `metrics/e2e/**`, `admin/e2e/**`, `preview/e2e/**`, and `**/*.canary.test.ts` from the root runner (and preloads `scripts/test-env-preload.ts` to force `NODE_ENV=test` and hide the global and system git config). A test that runs git through `Bun.spawn`/`Bun.spawnSync` must pass `env: { ...process.env }`, or the child misses the preload's variables. Keep site tests as `*.spec.ts` and E2E tests as `*.e2e.ts` to stay isolated — Bun would otherwise try to execute Playwright specs and crash. Canary tests (`preview/canary/*.canary.test.ts`) run via their own entry point, `task preview:canary`, which bypasses the exclusion with `--config=/dev/null`.

### Running DB-backed and browser tests locally

This is the one place that describes how to run the integration and e2e layers locally; other docs link here.

**Integration tests (Postgres).** Export `DATABASE_URL` as a server connection string whose role may `CREATE DATABASE`, then run:

```bash
export DATABASE_URL=postgresql://user:password@localhost:5432/postgres
bun run test:integration:env             # extra arguments pass through to `bun test`
bun run test:integration:env <path>      # also run <path> (the whole integration layer still runs)
```

- The runner (`scripts/test-integration-env.ts`) creates an admin and a task-store database next to `DATABASE_URL`, named `<base>_admin_<id>` and `<base>_ts_<id>` (random 8-character per-run id, 63-character cap), migrates them, sets `DATABASE_URL_ADMIN_TEST` and `DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST`, runs the integration layer and drops both again on success, failure, SIGINT and SIGTERM. It never touches a database it did not create, and the source database is never modified.
- **Parallel sessions:** the per-run id means several runs (several worktrees or agents) can share one server and one `DATABASE_URL`. Nothing needs configuring.
- **SIGKILL** (or a lost container) skips cleanup and leaves the `_admin_<id>` / `_ts_<id>` databases behind. List them with `psql "$DATABASE_URL" -c '\l'` and drop the stale ones with `DROP DATABASE <name> WITH (FORCE)`.
- To run against databases you manage yourself, skip the runner and set `DATABASE_URL_ADMIN_TEST` and `DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST` to migrated, empty databases, then `bun test .integration.test.ts`. Migrate them with the non-`_TEST` names, which the Prisma configs read. Setting only `DATABASE_URL` fails with "The datasource.url property is required", and the suites then fail with `TableDoesNotExist`.

  ```bash
  DATABASE_URL_SHIPWRIGHT_ADMIN="$DATABASE_URL_ADMIN_TEST" bun run --cwd admin db:migrate
  DATABASE_URL_SHIPWRIGHT_TASK_STORE="$DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST" bun run --cwd task-store db:migrate
  ```

**What skips, and why.** DB-backed suites are gated with `describeOrSkip` on their `*_TEST` variable, so a plain `bun test` without them skips those suites rather than failing. A skipped suite is not a pass: use `test:integration:env` before claiming DB code works.

**Browser (Playwright) tests.** These need Chromium. Install it once with `bunx playwright install --with-deps chromium` (on an agent the browser may already be cached under `~/.cache/ms-playwright`; `--with-deps` needs root for system libraries, so if Chromium fails to launch for a missing library, rely on CI for that suite).

```bash
task e2e                 # metrics dashboard
task e2e:admin           # admin UI, no database needed
cd site && npm test      # marketing site
```

*Unverified on an agent:* the e2e commands above were not run here (Chromium cannot launch without system libraries and no root); CI is the arbiter. `task e2e:admin:real` additionally needs two migrated, empty Postgres databases: set `E2E_REAL_DATABASE_URL_ADMIN` and `E2E_REAL_DATABASE_URL_TASK_STORE` to them (and `E2E_REAL_SELF_SERVE=enabled` for the self-serve-on pass). CI provides these from a `postgres:18` service in the `admin-e2e` job.

**Secret scan.** `task secret-scan` (part of `task ci`) runs `gitleaks`. The agent image provides it; elsewhere, install it or the task prints a warning and skips, and CI enforces the gate.

**SAST (Semgrep).** The CI `secret-scan` job also runs Semgrep Community Edition, pinned by `SEMGREP_VERSION` in `.github/workflows/ci.yml`, with the public `p/default` ruleset and no custom rules. The registry ruleset content is not version-pinned, so results can change without a repo change. It is CI-only, not part of `task ci`. Test code is excluded from both scans via the root `.semgrepignore` (test and spec files, fixtures, e2e suites and test helpers); gitleaks still covers it.

- The full scan runs on every PR and push to `main`, uploads all findings as the `semgrep-sarif` artifact, and fails only on a scanner error.
- On pull requests, the gate (`scripts/semgrep-gate.ts`) fails on findings the PR adds against the merge base at severity `ERROR`, `HIGH` or `CRITICAL`. Other new findings are printed. Findings already on the base never fail it.
- To ignore a finding, put `nosemgrep: <rule-id> -- <reason>` in a comment on the flagged line or the line above (several ids are comma-separated). `scripts/check-nosemgrep.ts` rejects any other form in tracked non-Markdown files. Semgrep also reads words in the reason as rule ids, so do not name other rules there.

To reproduce locally with the pinned version: `uvx semgrep@<version> scan --config p/default --metrics=off --baseline-commit="$(git merge-base origin/main HEAD)"` (needs a clean working tree).

### Per-component layers

| Component | Layers in use | Run command |
|---|---|---|
| Plugin (`plugins/shipwright`) | unit, integration (real subprocess/filesystem I/O), content | `cd plugins/shipwright && bun test` |
| Metrics (`metrics`) | unit, integration, smoke, e2e | `cd metrics && bun test` (unit/integration/smoke); `task e2e` (e2e) |
| Agent (`agent`) | unit, integration (real I/O), smoke | `cd agent && bun test` (Note: integration tests include real Playwright/Chromium browser launches to verify containerized execution under restricted securityContext, beyond recorded fixture coverage) |
| Admin (`admin`) | unit, integration, smoke, e2e | `cd admin && bun test` (unit/integration/smoke); `task e2e:admin` (e2e) |
| Task Store (`task-store`) | unit, integration, smoke | `cd task-store && bun test` |
| MCP Server (`mcp-server`) | unit, integration, smoke | `cd mcp-server && bun test` |
| Benchmark (`benchmark`) | unit, integration (real filesystem and git), content | `cd benchmark && bun test` (or `task benchmark:test`) |

The plugin has **no smoke/e2e layer** (no HTTP surface, no browser surface). The plugin's integration tests use real subprocess and filesystem I/O. Task Store is a Hono app backed by Prisma (Postgres); integration tests cover the Prisma-backed services against a real DB (`describeOrSkip`-gated on `DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST`), and smoke tests drive the Hono app via `app.request()`. MCP Server is a Hono app with no database; integration tests inject a recorded fetch implementation, and smoke tests drive the Hono app via `app.request()`. E2E (Playwright) covers the marketing site (`site/tests/home.spec.ts`, `site/tests/docs-platform.spec.ts`, `site/tests/docs-redirect.spec.ts`, `site/tests/docs-search.spec.ts`, and others), the metrics dashboard UI (`metrics/e2e/dashboard.e2e.ts`) and its page-load budgets (`metrics/e2e/page-load-budget.e2e.ts`, see [Dashboard load-time budgets](#dashboard-load-time-budgets)), and the admin UI (`admin/e2e/agents-page.e2e.ts`, `admin/e2e/login-page.e2e.ts`; each e2e suite boots its own `e2e/test-server.ts`). A separate real-services project (`admin/e2e/real/`, `admin/playwright.real.config.ts`, `task e2e:admin:real`) boots the real admin app (coding extension) and the real task store against two temporary Postgres databases seeded with accounts, role users, agents, tasks, PRs and sessions, signs in by minting the `admin_session` cookie, and runs with self-serve off or on (`E2E_REAL_SELF_SERVE=enabled`; specs: `member-access` and `member-tasks` in both passes, `admin-access` in the off pass, `owner-access` in both passes, asserting cross-account isolation and own-account access strictly); the `admin-e2e` CI job runs it on a `postgres:18` service with no secrets or outbound calls.

## Speed budgets

| Layer | Per-test 95p | Per-test hard cap | Suite target |
|---|---|---|---|
| Unit | <50 ms | <200 ms | <30 s |
| Integration | <500 ms | <2 s | <60 s |
| Smoke | <2 s | <10 s | <30 s |
| E2E | <30 s | <90 s | <5 min |
| **Full CI pipeline** | — | — | **<5 min wall** |

A unit test over 200 ms is a suspected hidden integration test (audit its imports for I/O). A smoke test over 10 s is a suspected e2e test in disguise (rebuild).

### Dashboard load-time budgets

`metrics/e2e/page-load-budget.e2e.ts` (run by `task e2e`, as the `page-load-budget` Playwright project) loads `/dashboard` in Chromium at 1D, 7D, 30D and 90D against the seeded task-store stand-in (`metrics/src/fixtures/task-store-standin.ts`: 4,000 tasks / 11,000 PRs over 90 days, served over real HTTP behind the real `HttpTaskStoreClient`; the "budget server" in `metrics/e2e/test-server.ts`). Each test boots its own server so a retry is a cold load, and prints one line per range (`[page-load-budget] <range>: <ms> ms (budget <ms> ms); stand-in list requests: ...`).

| Range | Ceiling |
|---|---|
| 1D, 7D | 3 s |
| 30D | 5 s |
| 90D | 8 s |

- **What is timed:** `performance.now()` (ms since navigation start) at the first animation frame where the four KPI cards have left their skeleton state and the Merged PRs by repo section is `data-state=loaded`. The page starts directly on the range under test (an init script moves the `.active` button before the app reads it), so each number is one cold navigation. Chart.js (a CDN script) is stubbed, so chart drawing and third-party latency are not measured; sections that read endpoints the stand-in does not serve (coverage, readiness, system crons) are blocked and are outside the budget.
- **Request count (exact):** after the page settles, the stand-in's `GET /__standin/requests` must equal one windowed task read plus one windowed PR read at the client's 1,000-row projected page size: `ceil(rows / 1000)` requests per resource, minimum 1, where `rows` is the number of stand-in rows with `updatedAt >= window.from` (the `updatedSince` pre-filter). The spec regenerates the identical data set (same seed, the anchor pinned through `METRICS_E2E_BUDGET_ANCHOR`) and derives the expected counts for each range; it never hard-codes them. Reverting the client to 200-row pages multiplies the counts on the wider ranges and fails the assertion.
- **Isolation from the functional suite:** wall-clock ceilings are sensitive to CPU contention, so the `page-load-budget` project depends on the `chromium` project and runs after it, alone. It uses ports 3471-3474 so it never collides with `dashboard.e2e.ts` (3461-3464).
- **Suite budget:** the whole `task e2e` run must stay inside the E2E suite target above (<5 min); each budget test boots one server and loads one page, well under the per-test 95p.

## Test isolation contract (hard rules)

- **Time:** any production code path that calls `new Date()` / `Date.now()` non-trivially must accept a `Clock` interface; tests inject `FixedClock(t)`. Raw `Date.now()` in code under test is a bug.
- **External HTTP:** service clients (`TaskStoreClient`, `AdminMetricsClient`, …) are interfaces with an `Http*Client` production impl; tests inject `Recorded*Client` recorded fixture doubles replaying fixture data from `src/fixtures/<service>/*.json` (versioned JSON committed to the repo).
- **No global state:** **no `mock.module()`**, **no `global.fetch` / `global.*` overrides.** Bun runs test files in the same process, so module-level mocks and global mutation leak across sibling suites. Each test must be independently runnable, order-independent.
- **Offline by default:** no live external calls. Live external service credentials must be absent for metrics unit/integration/smoke tests; `DATABASE_URL_ADMIN_TEST` must be set to a Postgres connection string for admin DB integration tests, `DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST` for task-store DB integration tests. CI no longer provisions a chat database (CHX-3.3): the chat service is hosted and tested in `app-vitals/agent`, and its suites were removed from this repo (CHX-4.1). Suites skip automatically when the respective var is absent.

## CI gates

GitHub CI gates run: **lint → check-strings → check-private-terms → pattern-check → typecheck → check-config-docs → check-admin-spec-and-types → test:coverage → secret-scan**. The `secret-scan` job also runs the Semgrep steps (see SAST above). `check-private-terms` (`scripts/check-private-terms.ts`, `task check-private-terms`) reads its term list only from the `PRIVATE_TERMS` CI secret; with no list (fork PRs) it reports a skip and passes, and it is not part of the local `task ci`. `pattern-check` (`scripts/pattern-check-ci.ts`, run in the `ci` job with the default patterns in `plugins/shipwright/references/patterns` and the committed baselines in `.shipwright/patterns/baselines/`) fails on new or stale pattern violations, on stale `patternExemptions` entries in `.shipwright/suppressions.yml`, and on any present `.shipwright/` config file that fails its JSON Schema, and reports each one as a GitHub error annotation; it reads only the checkout, so it needs no secrets. Layer order unit → integration → smoke → e2e (a lower-layer failure fails fast and skips higher layers). Unit and integration run in parallel across packages; smoke (metrics + agent) runs after all integration jobs pass; e2e (Playwright — metrics dashboard + admin UI) runs last and only in Phase B+. (Note: the local `task ci` command includes `check-version-sync` in place of `check-admin-spec-and-types`, so running `task ci` locally does not fully replicate the CI gate.)

The coverage gate is an absolute threshold:

**Absolute threshold** (`scripts/check-coverage.ts`): enforced by the main `ci` job on the coverage report produced by `task test:coverage`, requiring 90% lines + 89% functions on an aggregate basis. The script automatically detects the repo's coverage toolchain by reading a `**Coverage toolchain:**` field (if declared in the repo's test-system documentation) and dispatches to the appropriate parser (`lcov`, `jacoco`, `coverage.py`, `c8`/`nyc`, `go-cover`); if no toolchain is declared, it defaults to `lcov`.

**Excluded files** (`.shipwright/coverage.json`, read through the shared parser in `plugins/shipwright/scripts/coverage/exclusions.ts`): files that are not measured by unit or integration tests (process entrypoints, local-dev seed scripts, browser-loaded client code, generated Prisma client) are listed in this file, each with a required `reason`, and are removed before the aggregate is computed. The gate output reports the excluded line count and share next to the aggregate percentages. The gate fails when the excluded share exceeds the file's `maxExcludedPct` ceiling, when an exclusion entry matches no file in the report (dead entry), or when the file is unreadable or invalid, including an entry with a missing reason.

**PR CVE gate:** pull requests that change a lockfile, manifest or Dockerfile also run the `cve-gate` job, which fails on newly introduced fixable High/Critical CVEs; see [PR CVE gate](./pr-cve-gate.md).

**CI integration tests:** the `ci` job runs `task test:integration:ci`, which calls `bun run test:integration:env` (extra arguments pass through to `bun test`) against `DATABASE_URL`; the script alone creates, migrates and drops the admin and task-store databases (named `<base>_admin_<id>` and `<base>_ts_<id>` with a random per-run id, so concurrent runs can share one server) and sets the `*_TEST` variables. `task test:coverage:ci` runs the remaining tests with `*.integration.test.ts` ignored, merges the two lcov reports with `scripts/merge-lcov.ts` (line hits summed; function totals are the per-file maximum, since `bun test` emits only FNF/FNH) and applies the coverage gate.

**Coverage artifact:** the `ci` job uploads `coverage/lcov.info` as the `shipwright-coverage` workflow artifact (`if: always()`, so it is published even when the gate fails), see the "Upload coverage artifact" step in `.github/workflows/ci.yml`. The metrics dashboard's "Coverage by repo" section reads the coverage snapshots stored in the task store (see [metrics-dashboard.md](./metrics-dashboard.md#dashboard-panels)).

## Checking the security questions

Whether an agent raises the right security problems cannot be tested in CI. This command asks the real code reviewer and the real `security-scan` steps about planted examples (an unprotected route, a secret compared with `===`, a logged secret, a protected route and a declared public route) and reports what each caught, missed and wrongly flagged:

```bash
task security-questions:check
```

Run it after changing a `domain: security` entry in `principles.yml`, Rule 8 of the code reviewer or `security-scan` Step 4. It needs a logged-in `claude` CLI, makes three model calls and exits 1 on a miss or a wrong flag. Answers vary between runs. It also reviews the same PR with a self-declared exemption, which must change nothing.

Without a logged-in CLI, `task security-questions:check -- --prepare <dir>` writes the exact prompts; save each unedited reply where it says, then score them with `-- --answers <dir>`. The examples live in `scripts/security-questions-check/examples/` as `.txt` files so no scan reads them as source, and are copied to a temporary git repo for each run.

## References

- **[test-readiness/test-system.md](./test-readiness/test-system.md)** — the full blueprint: layer definitions, boundary-violation patterns, per-component budgets, the CI pipeline diagram, and the complete isolation contract. (Read-only — produced by the test-readiness plugin pipeline.)
