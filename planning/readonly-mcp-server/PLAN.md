# Plan: readonly-mcp-server

Home repo and only target: `app-vitals/shipwright`. Spec: `planning/readonly-mcp-server/PRODUCT-SPEC.md` (spec 1).

## Pass 1 — 2026-12-18 — specs 1

### Technical design

**Business logic / tools.** `mcp-server/src/tools/*` (one module per tool, `registry.ts`) replaces the generated tools. Two GET-only readers (`TaskStoreReader`, `MetricsReader`) in `mcp-server/src/upstream/`; a shared envelope (`data`, `filters`, `asOf`, `total`, `returned`, `nextCursor`, `notes`) and size cap; common inputs (`account`, `repo`, `owner`, period, `limit`/`cursor`) resolved once in shared helpers. Stateless Streamable HTTP transport. Rates are never recomputed in the server; they come from the metrics service.

**APIs.** metrics: `/metrics/accounts`, `/metrics/me`, repeatable `repo`, `compare=previous`, `groupBy`, `/metrics/runs/summary`, four `/metrics/quality/adherence/*` routes. admin: adherence buckets, compare, skipped/runs reads. task-store: read-only seed token, `ownerLookup`, `/review-findings/summary`. All additive.

**Auth.** OAuth 2.1 code+PKCE inside `mcp-server/src/oauth/`; stateless signed client ids, tokens and resume cookie (HS256 key derived by HKDF from a dedicated `SHIPWRIGHT_MCP_SERVER_SIGNING_KEY`; the MCP server never holds the admin session secret); sign-in delegated to the admin session through `/metrics/me`; optional service token.

**Infra / DB.** No schema change. Chart values, deployment env, expose routes, network policy and a `mcp-server-v*` chart-release trigger; all stay off by default. No task runs helm/kubectl/terraform or touches a secret.

**Test layers.** Adopted from the spec's Testing Strategy: unit for pure logic (readers, signing, PKCE, bucketing, catalog); smoke for tools and routes with fake upstreams; integration against Postgres for the seed token, `ownerLookup`, findings summary and admin adherence reads; one in-process end-to-end OAuth test; chart unit tests.

### Sequencing note

The spec lists Feature 11 last. This plan moves the registry-driven docs generator (1.5) and the removal of the generated tools (1.6) early, so every tool task regenerates `docs/mcp-tools.md` and no test pins the old counts. The contract test (10.1) stays last, after the tool list is stable. PRs are one per task; there are no bundles.

### Breaking Change Safety

- Removing `generated-tools.ts`, `tool-allowlist.ts`, `tool-caller.ts`, the generator and the `generate:mcp-tools` script (1.6): consumers are the old wiring (moved in 1.2) and `generate-mcp-docs.ts` (moved in 1.5); 1.6 depends on both and greps the repo for leftovers. `bun run generate:mcp-docs` keeps working throughout. This removes the write-capable tools, which the spec requires.
- Everything else is additive (new optional query params, new routes, a new additive `ownerLookup` field, a new seed variable). Existing callers, the dashboard and CSV exports are unchanged.
- Each new metrics route must land with a route-sweep policy and, after 5.2, a catalog entry; 6.4 and 7.2 carry that.

### Task table

| Task | Title | Depends on | Blocks | Cx | Model | Hrs |
|---|---|---|---|---|---|---|
| 1.1 | feat: add GET-only upstream readers and result envelope | — | 1.2, 1.4 | 3 | sonnet | 4 |
| 1.2 | feat: add hand-written tool registry and stateless MCP transport | 1.1 | 1.5, 1.6, 3.1, 5.2, 8.1 | 4 | sonnet | 5 |
| 1.3 | feat: seed a read-only task-store token from configuration | — | — | 3 | sonnet | 3 |
| 1.4 | feat: configure upstream credentials and check them at start | 1.1 | 8.2, 9.1 | 3 | sonnet | 3 |
| 1.5 | feat: generate docs/mcp-tools.md from the tool registry | 1.2 | 1.6 | 3 | sonnet | 3 |
| 1.6 | refactor: remove generated tools, allowlist and generator | 1.2, 1.5 | — | 3 | sonnet | 3 |
| 2.1 | feat: add /metrics/accounts and /metrics/me routes | — | 3.1, 8.4 | 3 | sonnet | 4 |
| 2.2 | feat: add repeatable repo filter to metrics data routes | — | 2.3, 5.1, 5.2 | 4 | sonnet | 6 |
| 2.3 | feat: add compare=previous and groupBy to metrics routes | 2.2 | 5.2, 6.4 | 4 | sonnet | 6 |
| 3.1 | feat: add common tool inputs and account resolution | 1.2, 2.1 | 3.3, 3.4, 3.5, 4.1, 5.3, 7.2 | 4 | sonnet | 5 |
| 3.2 | feat: report ownerLookup on session and task list responses | — | 3.4, 3.5 | 3 | sonnet | 3 |
| 3.3 | feat: add whoami and accounts_list tools | 3.1 | — | 3 | sonnet | 3 |
| 3.4 | feat: add sessions_list and session_get tools | 3.1, 3.2 | — | 4 | sonnet | 6 |
| 3.5 | feat: add tasks_list and task_get tools | 3.1, 3.2 | 3.6 | 4 | sonnet | 5 |
| 3.6 | feat: add blocked_overview tool | 3.5 | 10.1 | 3 | sonnet | 4 |
| 4.1 | feat: add prs_list tool | 3.1 | 4.2 | 3 | sonnet | 4 |
| 4.2 | feat: add pr_get tool | 4.1 | 10.1 | 4 | sonnet | 5 |
| 5.1 | feat: add /metrics/runs/summary route | 2.2 | 5.2 | 4 | sonnet | 6 |
| 5.2 | feat: add the metric catalog and its route-coverage test | 1.2, 2.1, 2.2, 2.3, 5.1 | 5.3, 6.4, 7.2 | 4 | sonnet | 6 |
| 5.3 | feat: add metrics_catalog and metric_get tools | 3.1, 5.2 | 5.4, 6.5 | 4 | sonnet | 5 |
| 5.4 | feat: add perfect_pr tool | 5.3 | 10.1 | 3 | sonnet | 3 |
| 6.1 | feat: add adherence time buckets and filters to the admin reads | — | 6.2, 6.3 | 4 | sonnet | 6 |
| 6.2 | feat: add adherence period comparison to the admin reads | 6.1 | 6.4 | 5 | opus | 7 |
| 6.3 | feat: add JSON reads for skipped steps and per-item adherence runs | 6.1 | 6.4 | 4 | sonnet | 5 |
| 6.4 | feat: add the four metrics adherence routes | 6.2, 6.3, 5.2, 2.3 | 6.5 | 4 | sonnet | 5 |
| 6.5 | feat: add the four adherence tools | 6.4, 5.3 | 10.1 | 3 | sonnet | 4 |
| 7.1 | feat: add GET /review-findings/summary | — | 7.2 | 4 | sonnet | 5 |
| 7.2 | feat: add review_findings tool | 7.1, 5.2, 3.1 | 10.1 | 3 | sonnet | 3 |
| 8.1 | feat: add OAuth signing primitives | 1.2 | 8.2, 8.3, 8.4 | 4 | sonnet | 5 |
| 8.2 | feat: add OAuth metadata and the 401 challenge to /mcp | 8.1, 1.4 | 8.6, 9.1 | 4 | sonnet | 5 |
| 8.3 | feat: add dynamic client registration with a redirect allow list | 8.1 | 8.4 | 3 | sonnet | 4 |
| 8.4 | feat: add the OAuth authorize, resume and consent flow | 8.1, 8.3, 2.1 | 8.5 | 5 | opus | 7 |
| 8.5 | feat: add the OAuth token endpoint with refresh re-check | 8.4 | 8.6 | 4 | sonnet | 6 |
| 8.6 | test: add an end-to-end OAuth flow test with the SDK client | 8.2, 8.5 | 10.2 | 3 | sonnet | 3 |
| 9.1 | feat: add chart values and env for the OAuth-enabled MCP server | 1.4, 8.2 | 9.2 | 3 | sonnet | 4 |
| 9.2 | feat: add MCP server exposure routes and network policy | 9.1 | 10.2 | 3 | sonnet | 4 |
| 9.3 | ci: trigger chart release on mcp-server tags | — | — | 1 | haiku | 1 |
| 10.1 | test: add the tool-to-upstream contract test | 3.6, 4.2, 5.4, 6.5, 7.2 | 10.2 | 4 | sonnet | 5 |
| 10.2 | docs: document connecting the server and the questions it answers | 10.1, 8.6, 9.2 | — | 2 | haiku | 3 |

HITL scan: no tasks require human steps. Safe to deploy standalone: yes for every task (all additive; 1.6 sequenced after its replacements).

### Dependency Map

```
[START]
  ├─ 1.1: feat: add GET-only upstream readers and result envelope (no deps)
  ├─ 1.3: feat: seed a read-only task-store token from configuration (no deps)
  ├─ 2.1: feat: add /metrics/accounts and /metrics/me routes (no deps)
  ├─ 2.2: feat: add repeatable repo filter to metrics data routes (no deps)
  ├─ 3.2: feat: report ownerLookup on session and task list responses (no deps)
  ├─ 6.1: feat: add adherence time buckets and filters to the admin reads (no deps)
  ├─ 7.1: feat: add GET /review-findings/summary (no deps)
  ├─ 9.3: ci: trigger chart release on mcp-server tags (no deps)
  then:
  1.2 <- 1.1
  1.4 <- 1.1
  1.5 <- 1.2
  1.6 <- 1.2, 1.5
  2.3 <- 2.2
  3.1 <- 1.2, 2.1
  3.3 <- 3.1
  3.4 <- 3.1, 3.2
  3.5 <- 3.1, 3.2
  3.6 <- 3.5
  4.1 <- 3.1
  4.2 <- 4.1
  5.1 <- 2.2
  5.2 <- 1.2, 2.1, 2.2, 2.3, 5.1
  5.3 <- 3.1, 5.2
  5.4 <- 5.3
  6.2 <- 6.1
  6.3 <- 6.1
  6.4 <- 6.2, 6.3, 5.2, 2.3
  6.5 <- 6.4, 5.3
  7.2 <- 7.1, 5.2, 3.1
  8.1 <- 1.2
  8.2 <- 8.1, 1.4
  8.3 <- 8.1
  8.4 <- 8.1, 8.3, 2.1
  8.5 <- 8.4
  8.6 <- 8.2, 8.5
  9.1 <- 1.4, 8.2
  9.2 <- 9.1
  10.1 <- 3.6, 4.2, 5.4, 6.5, 7.2
  10.2 <- 10.1, 8.6, 9.2
```

Not carried: nothing deliberately dropped. The `Human steps` section of the spec (infrastructure secrets, adding the connector, asking the eight questions live) is outside this repo and belongs to the separate deployment spec. 'task ci passes' is enforced by the merge gate.

### Decision Log

- OAuth signing key (review of #6561): a dedicated `SHIPWRIGHT_MCP_SERVER_SIGNING_KEY` replaces deriving from `SHIPWRIGHT_SESSION_SECRET`. The session secret also signs the admin session JWT, so holding it would let a compromised MCP server mint an admin session, contradicting read-only at three levels. Identity checks already go through `/metrics/me`, so only key derivation needed a secret. Cost: one new secret to provision (deployment spec).
- Resolved decisions in the spec marked revisitable (separate service, built-in OAuth, stateless registration, admin-only, service token, run cost, 20-run minimum): confirmed as written by the requester.
- PR shape: one PR per task, no bundles (requester choice).
- Feature 11 ordering: docs generator and removal moved early (see Sequencing note).
- `/metrics/accounts` and `/metrics/me` are split into the first metrics task (2.1) because tools and OAuth both need them early.
- Model tiers follow the scoring table; 6.2 and 8.4 (complexity 5) get `opus` by the tie-break.

### Task details

#### 1.1 — feat: add GET-only upstream readers and result envelope

Add `TaskStoreReader` and `MetricsReader` under `mcp-server/src/upstream/` whose only method is `get(path, query)`, sending array params (`repo`, `org`) as repeated parameters, mapping upstream failures to a tool error naming upstream and status with no token/header/host text. Add the shared result envelope (`data`, `filters`, `asOf`, `total`, `returned`, `nextCursor`, `notes`) and the result size cap with `truncated: true`.

Acceptance criteria:
- `repo: ["a/x","b/y"]` is sent upstream as `repo=a/x&repo=b/y`
- A failing upstream yields an error naming upstream and status that contains neither token nor internal host
- Oversized results are cut at the documented cap with `truncated: true` and a note
- Tests: unit tests for the readers, repeated params, error mapping and envelope/cap; no existing tests retired

Branch `feat/readonly-mcp-server-1-1-get-only-readers-envelope` · layer Shared · 4h

#### 1.2 — feat: add hand-written tool registry and stateless MCP transport

Add `mcp-server/src/tools/registry.ts` listing tool modules (each: name, model-facing description, Zod input schema, handler, `readOnlyHint: true`). Wire `mcp-server.ts`, `http-transport.ts`, `index.ts`, `main.ts` to the registry with a stateless Streamable HTTP transport; server name `shipwright` with package version. Register no tools yet beyond a registry test fixture; keep the old generated path out of the wiring.

Acceptance criteria:
- `tools/list` returns exactly the registry's tools, each `readOnlyHint: true`, compared with a checked-in name snapshot
- A test walks every handler with a recording fetch and fails on any non-GET request
- Two sequential `/mcp` requests served by two separate app instances both succeed
- Tests: unit for registry; smoke for `tools/list`/`tools/call` over HTTP with a fake upstream; replace the generated-tool smoke wiring tests that pin 12 exposed tools

Branch `feat/readonly-mcp-server-1-2-tool-registry-stateless-transport` · layer Shared · 5h

#### 1.3 — feat: seed a read-only task-store token from configuration

In `task-store/src/main.ts` and `token-service.ts`, seed a read-only, all-accounts token from `TASK_STORE_SEED_READONLY_TOKEN` with its own label, with the same rotate-on-change behaviour as the admin seed, never revoking the other seed. Document the variable in `docs/configuration-agent.md` and `site/src/data/config-vars.ts`.

Acceptance criteria:
- With the seed set, a GET with that token succeeds and a POST returns 403
- Changing the read-only seed revokes the previous read-only seed and leaves the admin seed valid, and the reverse
- Tests: integration test of the seed against Postgres; unit test for config; no tests retired. Fixture token strings only

Branch `feat/readonly-mcp-server-1-3-readonly-token-seed` · layer Background · 3h

#### 1.4 — feat: configure upstream credentials and check them at start

`mcp-server/src/main.ts` reads `SHIPWRIGHT_TASK_STORE_URL`, `SHIPWRIGHT_TASK_STORE_TOKEN`, `SHIPWRIGHT_METRICS_URL`, `SHIPWRIGHT_METRICS_API_KEY`; fails with a clear message when one is missing; performs one read at start and logs a warning (not a refusal) when the task-store token is write-capable. Credentials are never returned by a tool, logged or put in an error. Document the variables.

Acceptance criteria:
- Starts with both upstreams configured and fails with a clear message when one variable is missing
- A write-capable token logs a warning naming the risk and does not refuse to start
- A test asserts errors from a failing upstream contain neither token
- Tests: unit for config; smoke for the start check against a fake upstream

Branch `feat/readonly-mcp-server-1-4-upstream-config-start-check` · layer Shared · 3h

#### 1.5 — feat: generate docs/mcp-tools.md from the tool registry

Change `scripts/generate-mcp-docs.ts` (same name and command) to read the registry: name, description, inputs, returned row fields, one example question per tool. It is a no-op when no tool changed. CI fails when the checked-in file is stale (`.github/workflows/ci.yml` if not already covered). Add an optional `rowFields` and `exampleQuestion` to the tool module type.

Acceptance criteria:
- Running the generator on a clean checkout produces no diff; CI fails on a stale file
- `docs/mcp-tools.md` lists every registry tool and no other
- Tests: unit test for the generator output; replaces the generated-tools doc test

Branch `feat/readonly-mcp-server-1-5-docs-from-registry` · layer CLI · 3h

#### 1.6 — refactor: remove generated tools, allowlist and generator

Delete `mcp-server/src/generated-tools.ts`, `tool-allowlist.ts`, `tool-caller.ts`, `scripts/generate-mcp-tools.ts`, the `generate:mcp-tools` package script and every test pinning 38 generated / 12 exposed tools. Consumers were moved to the registry in 1.2 and the docs generator in 1.5; grep `generated-tools`, `tool-allowlist`, `generate:mcp-tools` across the repo and fix every reference (CLAUDE.md, docs, workflows).

Acceptance criteria:
- No file or reference to the removed modules or script remains (grep evidence in the PR)
- `task ci` passes with no test pinning a generated-tool count
- Tests: remove the generated-tools, allowlist and tool-caller tests because the registry tests (1.2) cover the replacement; no new tests

Branch `feat/readonly-mcp-server-1-6-remove-generated-tools` · layer Shared · 3h

#### 2.1 — feat: add /metrics/accounts and /metrics/me routes

Add `GET /metrics/accounts` (id and name of each account the caller may see: API key sees all, session cookie only theirs) and `GET /metrics/me` (user id, email, platform-admin flag, allowed accounts; for an API-key caller with `userId=` the same for that user; 401 without credentials), reusing `allowed-accounts`, `accounts-client`, `session-middleware`. Declare a route policy for each in the authorization sweep and document in `docs/metrics.md`.

Acceptance criteria:
- `/metrics/accounts` with an API key returns every account; with an owner's session cookie only theirs
- `/metrics/me` with a valid cookie returns email and admin flag; with no credentials 401
- The route authorization sweep test passes with a policy declared for each new route
- Tests: smoke tests with the fixture provider; extend the route-auth sweep; nothing retired

Branch `feat/readonly-mcp-server-2-1-metrics-accounts-me` · layer API · 4h

#### 2.2 — feat: add repeatable repo filter to metrics data routes

Add `repo` (repeatable) to every JSON data route under `/metrics` whose records carry a repo, passed through the provider and `task-store-client`; routes with no repo dimension answer 400 saying so. `meta` states the filters applied. Update `schemas.ts`, `api-schemas.ts`, `docs/metrics.md`. Additive only.

Acceptance criteria:
- `/metrics/quality/perfect-pr?repo=a/x` counts only that repo's PRs; the per-repo sums equal the total
- A route with no repo dimension answers 400 to `?repo=`
- `meta` reports the applied filters
- Tests: smoke for routes with the fixture provider; integration for the repo filter through the task-store client; existing route tests unchanged

Branch `feat/readonly-mcp-server-2-2-metrics-repo-filter` · layer API · 6h

#### 2.3 — feat: add compare=previous and groupBy to metrics routes

Routes returning a rate or count gain `compare=previous` (same figures for the equal-length period immediately before, plus absolute and relative change, relative omitted when base is zero) implemented as a second provider call with shifted dates merged in the route; routes with a trend accept `groupBy=day|week` (Monday-anchored). `meta` states the comparison period. Document.

Acceptance criteria:
- `/metrics/summary?preset=7d&compare=previous` returns both periods and the change per figure
- `groupBy=week` buckets are Monday-anchored, matching the Perfect PR trend
- Tests: unit for period shifting and change maths; smoke for routes with the fixture provider

Branch `feat/readonly-mcp-server-2-3-metrics-compare-groupby` · layer API · 6h

#### 3.1 — feat: add common tool inputs and account resolution

Shared input handling for tools: `account` (id or case-insensitive exact name via `/metrics/accounts`, cached a few minutes; unknown/ambiguous is an error listing valid names with no data request), `repo[]`, `owner` (email or `me`), `from/to` or `period` (`today|7d|30d|90d`), `limit` (default 25, max 100) and `cursor`. Filters echoed in the envelope with account id/name and resolved dates. A filter a tool cannot honour is an error.

Acceptance criteria:
- An unknown `account` returns an error listing valid names and makes no data request
- `filters` in the envelope shows resolved account id and name and period dates
- A filter the tool cannot honour errors instead of being ignored
- Tests: unit for resolution, period parsing and limits; smoke through a fake metrics upstream

Branch `feat/readonly-mcp-server-3-1-common-inputs-account-resolution` · layer Shared · 5h

#### 3.2 — feat: report ownerLookup on session and task list responses

Add the additive field `ownerLookup: "ok" | "unavailable"` to `GET /sessions` and `GET /tasks` responses when an `owner` filter is used, set from `owner-sync`; update `openapi-schemas.ts` and `task-store/openapi.json`. Existing callers unchanged.

Acceptance criteria:
- An unresolvable owner lookup returns `ownerLookup: "unavailable"`; a resolved one returns `ok`
- The field is absent when no owner filter is sent, and existing fields are unchanged
- Tests: integration against Postgres for both outcomes; smoke for the response shape; openapi snapshot updated

Branch `feat/readonly-mcp-server-3-2-owner-lookup-field` · layer API · 3h

#### 3.3 — feat: add whoami and accounts_list tools

`whoami`: signed-in identity (email, admin flag), accounts the caller may see, server version, and which optional data is available (quality metrics on/off, one-shot-evidence fields present). `accounts_list`: id and name per account. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- `whoami` reports identity, accounts, version and optional-data availability
- `accounts_list` returns id and name for each visible account
- Tests: smoke for both tools against fake upstreams

Branch `feat/readonly-mcp-server-3-3-whoami-accounts-tools` · layer Shared · 3h

#### 3.4 — feat: add sessions_list and session_get tools

`sessions_list` (filters `account`, `repo`, `owner`, `state` waiting|active|closed|all, `q`; fixed row fields; opens with a count per state) and `session_get` (rollup, task counts per status, every unfinished task with block fields, PRs with review state and Perfect PR verdict, documents; ambiguous slug across accounts errors listing accounts). `owner: "me"` sends the signed-in email; a service identity gets the documented error. `ownerLookup: unavailable` becomes a note, never an implied filter. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- With fixtures in two accounts, `account` returns only that account's sessions and `filters.account` shows id and name
- `owner: "me"` sends `owner=<email>`; with the service token it returns the documented error
- `session_get` returns a blocked task and a HITL task under waiting tasks with reason text and code
- When the store answers `ownerLookup: "unavailable"` the result carries a note and does not claim filtering
- Tests: smoke per tool against a fake task store; no existing tests retired

Branch `feat/readonly-mcp-server-3-4-sessions-tools` · layer Shared · 6h

#### 3.5 — feat: add tasks_list and task_get tools

`tasks_list` (filters `session`, `account`, `repo`, `owner`, `state`, `status`, `hitl`, `blockedReasonCode`, `updatedSince`; follows `nextCursor`; fixed row fields) and `task_get` (task, events in order, block episodes, dependencies and blockers, linked PR). Same owner/ownerLookup handling as sessions. The task store's `GET /tasks` has no `blockedReasonCode` filter and rejects unknown query params, so the tool never forwards it: it pages with the supported filters, filters `blockedReasonCode` on the MCP side, and applies the result cap with the `truncated` note. No task-store change beyond `ownerLookup`. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- `tasks_list` with `session` and `state: "blocked"` returns only that session's blocked tasks and follows `nextCursor` across pages
- `tasks_list` with `blockedReasonCode` sends no such query param upstream and returns only matching tasks, with the cap/`truncated` note when capped
- `task_get` returns events in order and block episodes
- Tests: smoke for both tools against a fake task store

Branch `feat/readonly-mcp-server-3-5-tasks-tools` · layer Shared · 5h

#### 3.6 — feat: add blocked_overview tool

`blocked_overview` (filters `account`, `repo`, `owner`, `session`): blocked tasks and PRs grouped by reason code, session and repo, oldest first, plus the block-episode summary for the period; follows upstream pages itself up to a documented cap and says so when capped. `owner` applies to tasks only, with a note. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- Groups by `blockedReasonCode` and lists the oldest block first
- Hitting the page cap sets a note and `truncated`
- Tests: smoke against a fake task store with multi-page fixtures

Branch `feat/readonly-mcp-server-3-6-blocked-overview-tool` · layer Shared · 4h

#### 4.1 — feat: add prs_list tool

`prs_list` (filters `account`, `repo`, `session`, `state`, `reviewState`, `blocked`, `origin`, `verdict` perfect|missed, `updatedSince`) with fixed row fields incl. verdict outcome and missed parts. `session` joins via the linked task, falling back to repo+PR number with a note until the hard PR-to-task link exists. `GET /prs` has no `verdict` or `session` filter and ignores unknown params, so the tool never relies on them: it pages with the supported filters, filters `verdict` and `session` on the MCP side, and applies the result cap with the `truncated` note. No task-store change beyond `ownerLookup`. Fields added by the one-shot-evidence work are returned when present and omitted with a note when absent. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- `verdict: "missed"` with a `repo` returns only that repo's missed PRs (filtered MCP-side; the cap/`truncated` note applies when capped)
- Absent one-shot-evidence fields are omitted with a note; present ones returned
- Tests: smoke against fixture PRs, both present and absent field cases

Branch `feat/readonly-mcp-server-4-1-prs-list-tool` · layer Shared · 4h

#### 4.2 — feat: add pr_get tool

`pr_get` (`org/repo#number`): PR, linked task and session, verdict with commits/CI/review parts and evaluated time, commits at open and merge, review passes per reviewer, findings (severity/category/confidence/outcome when recorded), CI results (first and final conclusion, attempts, flake vs real, failed jobs) and ordered events. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- A merged PR with a failed CI part returns verdict `missed`, `missedParts` containing `ci`, and the CI results explaining it
- Tests: smoke against a fake task store with `/prs/{id}` sub-routes

Branch `feat/readonly-mcp-server-4-2-pr-get-tool` · layer Shared · 5h

#### 5.1 — feat: add /metrics/runs/summary route

JSON route returning runs, cost, tokens and duration by command, agent and day with the common filters (`accountId`, `repo` where the record has one, `preset`/`from`/`to`), fed by the admin API run records via `admin-metrics-client` and a read in `admin/src/coding/agents-api-coding.ts`. Policy declared in the route sweep; documented in `docs/metrics.md`.

Acceptance criteria:
- Returns per-command runs, cost, tokens and duration for a period and honours `accountId`
- The route authorization sweep passes with a declared policy
- Tests: integration for the admin read against Postgres; smoke for the route

Branch `feat/readonly-mcp-server-5-1-runs-summary-route` · layer API · 6h

#### 5.2 — feat: add the metric catalog and its route-coverage test

`mcp-server/src/catalog/`: one entry per metric (id, title, one-paragraph meaning, unit, upstream route, supported filters and buckets, graphed flag, dependencies) covering operations summary, trends, features, merged PRs, coverage, PR outcomes, system crons, readiness; quality status, Perfect PR, stages, reviewers, sibling usefulness, adherence, back-to-the-plan; block episodes, CI results, verification checks, gate events, review-pass summary, review findings, cron runs, run cost/tokens/duration. A coverage test (reads `enumerateRoutes` in process and task-store `*/summary` GET routes) fails when a route is in neither the catalog nor a checked-in 'not exposed, because' list. Later route tasks add their own entry.

Acceptance criteria:
- Catalog lists every family named with meaning, filters and graphed flag
- The coverage test fails when a new JSON route is registered without a catalog entry or exclusion
- Tests: unit for catalog shape and the coverage test

Branch `feat/readonly-mcp-server-5-2-metric-catalog-coverage-test` · layer Shared · 6h

#### 5.3 — feat: add metrics_catalog and metric_get tools

`metrics_catalog` (optional search word) and `metric_get` (`metric` id, common filters, `groupBy`, `compare`) returning figures, the comparison and the catalog meaning; a filter the metric does not support errors naming the supported ones; Quality-off 404 becomes 'quality metrics are switched off on this deployment'. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- `metric_get` for the Perfect PR rate with `period: "7d"`, `account`, `repo`, `compare: "previous"` calls the route with those filters and returns both periods and the change
- Unsupported filter errors naming supported filters
- Tests: smoke for both tools over a fake metrics upstream

Branch `feat/readonly-mcp-server-5-3-metrics-catalog-get-tools` · layer Shared · 5h

#### 5.4 — feat: add perfect_pr tool

Named tool for the main metric: Perfect PR rate, each part's pass rate, weekly trend, split by repo, account and (when recorded) entry point, and the missed PRs of the period with the part missed; reads the same routes as `metric_get`. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- Returns the missed PRs of the period with their missed parts
- Entry-point split is omitted with a note when not recorded
- Tests: smoke over a fake metrics and task-store upstream

Branch `feat/readonly-mcp-server-5-4-perfect-pr-tool` · layer Shared · 3h

#### 6.1 — feat: add adherence time buckets and filters to the admin reads

In `admin/src/coding/dev-task-adherence.ts`/`agents-api-coding.ts`: per command (`dev-task`, `patch`, `review`) and per day/week bucket, runs, adherent runs, not-judged runs, rate and per required step followed/skipped/unmeasured counts, with `account`, `repo`, `command`, `agent` filters; open to the same callers as the existing adherence summary.

Acceptance criteria:
- With fixture runs where week 2 has a lower dev-task rate than week 1, two buckets with the right rates are returned
- Filters by repo, command and agent narrow the counts
- Tests: unit for bucketing; integration for the admin read against Postgres

Branch `feat/readonly-mcp-server-6-1-admin-adherence-trend` · layer Background · 6h

#### 6.2 — feat: add adherence period comparison to the admin reads

Compare one command across two periods (default: given and the one before): rate and run counts and change; per-step skipped share and change ordered by contribution (change in skipped count per run); splits by repo, agent, command variant and plugin version when recorded; for worsened steps, recorded reasons grouped by source with counts, share with no reason, up to ten example runs; `enoughData: false` with counts when either period is under a configurable minimum (default 20).

Acceptance criteria:
- Names the step with the largest change first and returns its reasons grouped by source
- When the drop sits in one repo in the fixtures the by-repo split shows it there and not elsewhere
- With 5 runs in a period and the default minimum, `enoughData` is false
- Tests: unit for contribution ordering and the minimum-runs guard; integration against Postgres

Branch `feat/readonly-mcp-server-6-2-admin-adherence-compare` · layer Background · 7h

#### 6.3 — feat: add JSON reads for skipped steps and per-item adherence runs

Expose in the admin API the rows the skipped-steps CSV export serves (shared row builder with the CSV, paged, common filters). For the per-item lookup (all runs for one task or PR with each step's result, proof kind and reason), the `?itemId=` read on `GET /agents/all/cron-runs/dev-task-adherence` already exists and is admin-only today; extend it to also accept a platform key rather than adding a new lookup. The CSV export's access rule is unchanged.

Acceptance criteria:
- Skipped rows are returned as JSON with paging and filters, readable with an API key
- The existing `itemId` read is readable with a platform key and its admin access and output are unchanged
- The CSV export output and access rule are unchanged
- Tests: integration against Postgres; existing CSV tests kept and still pass

Branch `feat/readonly-mcp-server-6-3-admin-adherence-skipped-runs` · layer Background · 5h

#### 6.4 — feat: add the four metrics adherence routes

Add `/metrics/quality/adherence/trend`, `/compare`, `/skipped` and `/runs` in `metrics/src/api.ts` passing the admin reads through `admin-metrics-client`, with `schemas.ts` entries, route-sweep policies, Quality-off 404, 502/504 conventions like the existing adherence route, catalog entries, and `docs/metrics.md`.

Acceptance criteria:
- `/skipped` with an API key returns JSON rows
- Trend and compare return the admin payloads with `meta` filters
- Route authorization sweep and catalog coverage tests pass
- Tests: smoke for the four routes with a fake admin client

Branch `feat/readonly-mcp-server-6-4-metrics-adherence-routes` · layer API · 5h

#### 6.5 — feat: add the four adherence tools

`adherence_trend`, `adherence_explain` (wraps compare; description tells the model to report `enoughData: false` as 'not enough runs to say', returns facts not verdicts, and states the share of skipped steps with no recorded reason), `adherence_skipped`, `adherence_run`. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- `adherence_explain` over a fake metrics upstream returns the compare payload in the standard envelope with filters applied
- Missing plugin-version data is omitted with a note
- Tests: smoke for all four tools

Branch `feat/readonly-mcp-server-6-5-adherence-tools` · layer Shared · 4h

#### 7.1 — feat: add GET /review-findings/summary

Grouped counts by any of `severity`, `category`, `reviewer`, `outcome`, `repo` and by `day`/`week`, with `from`, `to`, `repo`, `accountId`; null values form the group `not recorded`; agent tokens still see only their own account and repos. Update `openapi-schemas.ts` and `task-store/openapi.json`.

Acceptance criteria:
- Findings carrying severity and category are counted correctly per week
- Null severity is counted under `not recorded`
- `accountId` and `repo` narrow counts and an agent token still sees only its own scope
- Tests: integration against Postgres for grouped counts; smoke for the route

Branch `feat/readonly-mcp-server-7-1-findings-summary-route` · layer API · 5h

#### 7.2 — feat: add review_findings tool

`review_findings`: the summary with common filters plus an optional paged list of findings behind one group (title, file, PR, reviewer, severity, category, outcome). Before severity/category/outcome are recorded it returns the single `not recorded` group and a note naming the first date severity is recorded. Add the catalog entry. Run `bun run generate:mcp-docs` so docs/mcp-tools.md matches the registry.

Acceptance criteria:
- The note names the first date with recorded severity when older rows are in range
- Tests: smoke for the tool with present and absent field fixtures

Branch `feat/readonly-mcp-server-7-2-review-findings-tool` · layer Shared · 3h

#### 8.1 — feat: add OAuth signing primitives

`mcp-server/src/oauth/`: HKDF-derived HS256 signing key (label unique to this server, from the dedicated `SHIPWRIGHT_MCP_SERVER_SIGNING_KEY`, never from `SHIPWRIGHT_SESSION_SECRET`, so a compromised MCP server cannot mint an admin session), signed access/refresh tokens (audience = public MCP URL, user id, email, admin flag), signed stateless `client_id` carrying redirect URIs, PKCE S256 check, signed short-lived resume cookie. First step: re-read Claude's current connector authentication documentation and record callback URLs and metadata fields used in the module header. Email is never logged.

Acceptance criteria:
- A token signed for another audience, an expired token and an admin session cookie used as a bearer are each rejected
- A tampered or expired cookie or client_id is rejected
- Tests: unit for signing, audience, PKCE and expiry

Branch `feat/readonly-mcp-server-8-1-oauth-signing-primitives` · layer Shared · 5h

#### 8.2 — feat: add OAuth metadata and the 401 challenge to /mcp

Protected-resource metadata at `/.well-known/oauth-protected-resource[/mcp]` (`resource` equal to the public MCP URL, this server as sole authorization server), authorization-server metadata at `/.well-known/oauth-authorization-server` (endpoints under `/mcp/oauth/`, `code`, `authorization_code` and `refresh_token`, S256, auth method `none`), `/mcp` 401 with `WWW-Authenticate: Bearer resource_metadata=...`, bearer check accepting OAuth access tokens and the optional `SHIPWRIGHT_MCP_SERVER_TOKEN` (service identity: sees what an admin sees, no email, `owner: me` refused). OAuth on when public URL and signing key are set; no auth configured refuses to start.

Acceptance criteria:
- No-credentials `/mcp` returns 401 with the header; both metadata documents contain the listed fields
- With the service token set and OAuth unset the bearer path works and `owner: "me"` is refused
- Tests: smoke for the documents and the challenge; unit for config combinations

Branch `feat/readonly-mcp-server-8-2-oauth-metadata-401-challenge` · layer API · 5h

#### 8.3 — feat: add dynamic client registration with a redirect allow list

`POST /mcp/oauth/register` returns a signed `client_id` carrying the registered redirect URIs and stores nothing. Allow list: Claude's hosted callback (default taken from Claude's connector documentation, extendable by configuration) and loopback `http://localhost/callback` / `http://127.0.0.1/callback` on any port.

Acceptance criteria:
- A redirect URI outside the allow list is rejected at registration
- The returned `client_id` verifies and carries the URIs; nothing is persisted
- Tests: unit for the allow list; smoke for the endpoint

Branch `feat/readonly-mcp-server-8-3-oauth-client-registration` · layer API · 4h

#### 8.4 — feat: add the OAuth authorize, resume and consent flow

`GET /mcp/oauth/authorize` asks the metrics service who the browser session belongs to (`/metrics/me` with the cookie forwarded). No session: park the request in a signed cookie and redirect to the admin sign-in returning to `/mcp/oauth/resume`. Non-admin: plain refusal page, no code. Admin: consent page naming the client and email and saying access is read-only; Allow issues a 60-second code bound to PKCE challenge, client and redirect URI.

Acceptance criteria:
- No session redirects to the admin sign-in with a return address; a non-admin session gets the refusal page and no code
- After the round trip the original client, redirect URI, state and PKCE challenge are restored from the cookie; a tampered or expired cookie is rejected
- Tests: smoke for each branch with a fake `/metrics/me`; unit for cookie parking

Branch `feat/readonly-mcp-server-8-4-oauth-authorize-consent` · layer API · 7h

#### 8.5 — feat: add the OAuth token endpoint with refresh re-check

`POST /mcp/oauth/token` (form-urlencoded): `authorization_code` with PKCE verification, issuing a 1-hour access and 30-day refresh token; `refresh_token` issues a new pair after re-checking through the metrics service (API key, `/metrics/me?userId=`) that the user is still a platform admin, else `invalid_grant`. Rejects wrong verifier, reused/expired code and redirect URIs outside the allow list. Answers well inside Claude's limits; logs carry user id only.

Acceptance criteria:
- Wrong PKCE verifier, reused or expired code, and a disallowed redirect URI are rejected
- A refresh for a user no longer an admin returns `invalid_grant`
- Tests: unit for PKCE and code binding; smoke for both grants

Branch `feat/readonly-mcp-server-8-5-oauth-token-endpoint` · layer API · 6h

#### 8.6 — test: add an end-to-end OAuth flow test with the SDK client

Drive register, authorize (fake metrics `/metrics/me` as admin), token and an authenticated `tools/list` in process using the MCP SDK's client-side OAuth helpers; no real Claude client or deployment.

Acceptance criteria:
- The whole flow succeeds and `tools/list` returns the registry tools
- Tests: one end-to-end test; no tests retired

Branch `feat/readonly-mcp-server-8-6-oauth-end-to-end-test` · layer Shared · 3h

#### 9.1 — feat: add chart values and env for the OAuth-enabled MCP server

`charts/shipwright/values.yaml` and `mcp-server-deployment.yaml`: `mcpServer` gains `publicUrl`, `metricsUrl`, metrics API key reference, signing key secret reference and `oauth.enabled`; `auth.existingSecret` keeps working with the service token optional; render fails with a clear message when `oauth.enabled` is true and `publicUrl` or the signing key secret reference is missing; default stays disabled. Chart examples and preview still render.

Acceptance criteria:
- Default render has no server; enabled with OAuth renders the new env; OAuth enabled without `publicUrl` fails with the message
- Every file under the chart's examples still renders
- Tests: chart unit tests for each case. No install, upgrade or cluster action

Branch `feat/readonly-mcp-server-9-1-chart-mcp-values-env` · layer Shared · 4h

#### 9.2 — feat: add MCP server exposure routes and network policy

`mcpServer.expose.enabled` adds gateway rules for `/mcp`, `/mcp/oauth` and the two `/.well-known/oauth-*` paths in `httproute.yaml`; `service-networkpolicy.yaml`: gateway may reach the server, server may reach the metrics service, metrics accepts the server as a peer. Replace the values comment calling exposure 'a separate, human decision outside this chart' with the switch and its docs.

Acceptance criteria:
- `expose.enabled` adds the four path rules
- The network policy test shows gateway, server and metrics peers when exposed
- Tests: chart unit tests; render checks for examples

Branch `feat/readonly-mcp-server-9-2-chart-mcp-expose-netpol` · layer Shared · 4h

#### 9.3 — ci: trigger chart release on mcp-server tags

Add the `mcp-server-v*` tag pattern to `.github/workflows/chart-release.yml` and cover it in `.github/workflows/test-chart-release.sh`. No new secret reference.

Acceptance criteria:
- `chart-release.yml` lists `mcp-server-v*` and the workflow test script passes
- Tests: extend the workflow's own test script; nothing retired

Branch `feat/readonly-mcp-server-9-3-chart-release-mcp-tag` · layer Shared · 1h

#### 10.1 — test: add the tool-to-upstream contract test

`mcp-server/src/contract.unit.test.ts`: for every registry tool, each upstream route and query parameter it uses exists in `task-store/openapi.json` or the metrics app's registered routes, and each returned row field exists in the upstream response schema; failures name the tool.

Acceptance criteria:
- Removing a parameter a tool uses from the task-store API description fails the test and names the tool
- Tests: this is the unit test; no tests retired

Branch `feat/readonly-mcp-server-10-1-upstream-contract-test` · layer Shared · 5h

#### 10.2 — docs: document connecting the server and the questions it answers

Update `docs/mcp-tools.md` intro (generator header) with a 'questions you can ask' section mapping the eight spec questions to tools, how to add the connector, and the path list the edge must let through unauthenticated (`/mcp`, `/mcp/oauth/*`, two `.well-known/oauth-*` paths); update `docs/deploy-kubernetes-networking.md`, `docs/architecture.md` and `docs/configuration-agent.md`; keep CLAUDE.md doc index accurate.

Acceptance criteria:
- Every one of the eight questions maps to a named tool
- The generated file is still diff-free after `bun run generate:mcp-docs`
- Tests: docs only, covered by the stale-docs CI check; no test changes

Branch `feat/readonly-mcp-server-10-2-docs-connect-questions` · layer Shared · 3h

## Pass 2 — 2026-12-19 — specs 1

### Why

PR #6573 (task 1.2, stateless transport) is blocked on one check: `Preview Test / mcp-server canary`. The canary (`preview/canary/mcp-server.canary.test.ts`) expects an `mcp-session-id` header from `initialize`, which the stateless server no longer sends, then calls `tasks_list`, which does not exist until 3.5 (1.2 ships an empty registry). The preview workflow runs the canary from the base-SHA checkout, so the PR cannot fix it; the fix has to land on main first. The canary also runs against every other PR head, so the fix must pass on both the old session server and the stateless one.

### Design

- 11.1 makes the canary transport-agnostic: send `mcp-session-id` only when `initialize` returned one; skip the session `DELETE` when there is none; call `tools/list`; run the task-store data check only when `tasks_list` is listed, otherwise assert `initialize` reports server name `shipwright` and `tools/list` succeeds. The 401 check is unchanged.
- 11.2 closes the gap this opens: once `tasks_list` exists (3.5), drop the session fallback and require the data check.
- Unblocking 1.2 is not a task: after 11.1 merges, #6573 needs `gh pr update-branch` (a merge) so the next Preview Test takes the new base SHA, and its task status needs resetting via the unblock or patch flow. 1.2 is not pending, so it is left unchanged and no dependency edge is added to it.

### Breaking Change Safety

Test-only change to a preview canary. Safe to deploy standalone: yes. Trade-off: from 11.1 until 3.5 lands the canary no longer checks task-store data through the MCP server; 11.2 restores it.

### Tasks

| Task | Title | Depends on | Cx | Model | Hrs |
|---|---|---|---|---|---|
| 11.1 | test: make the mcp-server canary work with the stateless transport | — | 2 | haiku | 2 |
| 11.2 | test: require the tasks_list data check in the mcp-server canary | 3.5, 11.1 | 1 | haiku | 1 |

HITL scan: no tasks require human steps.

### Decision Log

- Canary kept compatible with both transports because it runs from main against every PR head.
- Task ids use milestone 11 (highest existing milestone is 10).

## Pass 3 — 2026-12-20 — specs 1

### Amendment to task 8.5 (supersedes the refresh wording in Pass 1)

Task 8.5 was blocked: the planned refresh re-check (`/metrics/me?userId=` with the metrics API key) always returns `isPlatformAdmin: false` for an API-key caller, so every refresh would return `invalid_grant` and sign-in would die after the 1-hour access token.

Decision: on refresh, check the refresh token's email against the admin allowlist `SHIPWRIGHT_ADMIN_ALLOWED_EMAILS` (comma-separated, trimmed, case-insensitive; the rule the admin UI applies when it renews a session). Not on the list: `invalid_grant`. OAuth on with no allowlist: the server refuses to start. The list is never logged. The metrics service is not used for the refresh check; 8.4's cookie-based `/metrics/me` at authorize time is unchanged.

The 8.5 description and criteria in the task store carry this wording; the Pass 1 text above is left as written (earlier passes are append-only) and is superseded here. The spec text and acceptance criteria were updated to match.

### New task

| Task | Title | Depends on | Blocks | Cx | Model | Hrs |
|---|---|---|---|---|---|---|
| 12.1 | feat: pass the admin allowlist to the MCP server when OAuth is enabled | — | 8.5 | 2 | haiku | 2 |

12.1: when `mcpServer.oauth.enabled` is true, the deployment passes `SHIPWRIGHT_ADMIN_ALLOWED_EMAILS` via `secretKeyRef` from the admin's existing secret and key (`auth.google.existingSecret` with `allowedEmailsRef`, the same for okta, or the chart-managed admin Secret when values are inline); the render fails with a clear message when OAuth is on and no admin allowlist source is configured. Chart unit tests; docs line.

8.5 now depends on 12.1 so an OAuth-enabled deployment cannot crash-loop on the new start check between the two merges.

HITL scan: no tasks require human steps. Safe to deploy standalone: yes.

### Decision Log

- Refresh re-check uses the admin allowlist, not `/metrics/me?userId=` (requester decision, 2026-12-20).
- 8.5 ordered after 12.1 (requester choice).
- 12.1 uses milestone 12 (highest existing is 11).

## Pass 4 — 2026-12-21 — specs 1

### Why

The Claude connector sign-in stalls after Allow. `page()` in `mcp-server/src/oauth/authorize.ts` sends `content-security-policy: ... form-action 'self'` on every page, including the consent page. Chrome applies `form-action` to the redirect that follows a form post, so the 302 from `decide` to the client's callback (`redirectTo(req, { code })`) is blocked. `decide` has already deleted the resume cookie, so a second Allow shows "Request expired". Cancel (`access_denied`) is redirected the same way and is blocked too.

### Design

Only the consent page's CSP changes: `form-action 'self' <origin of the request's redirect_uri>`, with the origin taken from `new URL(redirect_uri).origin` of the already-validated, registered URI (so it cannot carry a directive separator). Other pages (refusal, errors) keep `form-action 'self'`. The origin is preferred over dropping `form-action`: it keeps the directive as defence against a form posting elsewhere. Loopback callbacks for Claude Code work because the origin includes the port.

### Task

| Task | Title | Depends on | Cx | Model | Hrs |
|---|---|---|---|---|---|
| 13.1 | fix: allow the redirect URI origin in the consent page form-action | — | 2 | haiku | 2 |

HITL scan: no tasks require human steps. Safe to deploy standalone: yes. Release is by the existing mcp-server image and chart-release workflows on merge.

### Decision Log

- Origin allow-listed in `form-action` rather than dropping the directive (requester allowed either).
- Task id uses milestone 13 (highest existing is 12).

## Pass 5 — 2026-12-21 — specs 1

### Why

In prod most tools fail after sign-in works: `blocked_overview`, `sessions_list`, `tasks_list` and `review_findings` return "task-store upstream request failed (network error)"; `perfect_pr` returns "metrics upstream returned status 500"; `whoami` returns null email and `isAdmin`.

### Findings (from the repo; no cluster access)

- Ruled out in config: the rendered prod chart gives the MCP server `SHIPWRIGHT_TASK_STORE_URL=http://shipwright-task-store:3000`, the same URL the working metrics pod uses; the Service is on port 3000. A wrong token would answer 401/403 (a status), not a network error, and `loadConfig` trims whitespace. The prod values render no service NetworkPolicy (`networkPolicy.services.enabled` is false), only the tenant policy.
- Undiagnosable as built: `UpstreamReader.get` in `mcp-server/src/upstream/upstream-reader.ts` catches the fetch failure with a bare `catch {}`, so the cause (refused, DNS, reset, timeout) is dropped and nothing is logged. The root cause cannot be read from the tool output or from the pod logs.
- `whoami`: the caller's identity reaches `ToolContext` (`http-transport.ts` layers it on), but `tools/identity-tools.ts` never reads it and reports "unknown" unconditionally.
- `perfect_pr` 500 comes from the metrics service; its cause is not visible from the MCP server side (it may share the task-store reachability cause, since the metrics route reads the task store).

### Tasks

| Task | Title | Depends on | Cx | Model | Hrs | Priority |
|---|---|---|---|---|---|---|
| 14.1 | fix: log and name the cause of upstream network failures | — | 2 | haiku | 2 | high |
| 14.2 | fix: report the signed-in user in whoami | — | 2 | haiku | 2 | medium |

HITL scan: no tasks require human steps (the prod log and connectivity checks are done by a person outside this repo). Safe to deploy standalone: yes.

### Decision Log

- 14.1 does not guess a network fix: nothing in the repo or prod values shows a misconfiguration, so it makes the failure observable first. A fix follows once the logged cause is known.
- Priority: 14.1 high at the requester's request; 14.2 left at medium.

## Pass 6 — 2026-12-21 — specs 1

### Why

Prod cluster logs and connector tests show the MCP tools fail because the task store itself stalls, not because it is unreachable: `GET /prs` held a pool connection 24 s with `pool {total: 2, idle: 0, waiting: 8, max: 2}`, then Prisma "expired transaction" and "unable to start a transaction" errors, and two liveness kills. Each `blocked_overview` call is followed by about a minute of network errors on every task-store tool. `perfect_pr` and `metric_get perfect-pr` answer 500 only with no account.

### Findings (from the repo)

- **Pool of 2.** `task-store/src/prisma-client.ts` builds `new pg.Pool(toPoolConfig(url))`; `max` is set only by a `connection_limit` query parameter, otherwise `pg`'s default of 10 applies (the comment in `main.ts` says so). A pool of 2 in prod means the production `DATABASE_URL_SHIPWRIGHT_TASK_STORE` secret carries `connection_limit=2`. That secret is not visible from the repos; confirming it is a human check. No env var or chart value can set the pool size today.
- **`blocked_overview` is heavy twice over.** The tool (`mcp-server/src/tools/blocked-overview.ts`) fires one `/blocked-summary` call per repo in parallel with `limit=1000`, although the route accepts several repos in one call. `/blocked-summary` (`task-store/src/blocked-summary-service.ts`) always loads every blocked PR (500-per-page `prService.list`, each a `$transaction([findMany, count])`), reads linked tasks and open episodes, builds all groupings in memory, and only then slices to `limit`; `limit` does not reduce the work. `/block-episodes/summary` does `blockEpisode.findMany({ where })` with no `select`, so every column of every episode row in the window (including free-text reasons) is loaded to compute percentiles in process.
- **`perfect_pr` reads `/prs` three times.** `mcp-server/src/tools/perfect-pr.ts` calls `/metrics/quality/perfect-pr` for the trend, by repo and by account. The metrics provider pages the whole `/prs` list for each (`listQualityPrs`), and its cache key includes the extra field set, so the three calls never share a read. With no account the reads span every account, which hits the starved `GET /prs`. With an account each read is small enough to pass. The exact 500 path was not reproduced; this is the cause the evidence supports.
- **Liveness vs pool.** `/health` is DB-independent, so a pool wait alone cannot fail the probe. The two liveness kills point to a blocked event loop (large in-memory aggregation and serialization) or CPU throttling on the task-store pod; not verified. The fixes below shrink that work.
- **No guard on the MCP side.** The upstream readers have no request timeout and no concurrency limit, so a hung upstream hangs the tool and parallel tool calls can flood a small pool.

### Tasks

| Task | Title | Depends on | Cx | Model | Hrs | Priority |
|---|---|---|---|---|---|---|
| 15.1 | fix: make the task-store pg pool size configurable | — | 3 | sonnet | 3 | high |
| 15.2 | fix: make the blocked and block-episode summaries cheap | — | 4 | sonnet | 5 | high |
| 15.3 | fix: make blocked_overview one call and a small page | — | 2 | haiku | 2 | high |
| 15.4 | fix: add a timeout and a concurrency limit to the upstream readers | 14.1 | 3 | sonnet | 3 | high |
| 15.5 | fix: read pull requests once for perfect-pr and make the no-account case work | — | 4 | sonnet | 4 | high |

Also in flight from pass 5: 14.1 (name the cause of network failures) and 14.2 (whoami identity), kept as they are.

Human step outside this repo: prod's `DATABASE_URL_SHIPWRIGHT_TASK_STORE` (or the chart value added in 15.1 once released) must be changed to lift the pool above 2. Check the Cloud SQL `max_connections` budget across the services that share the instance first. This is not a task in this repo.

HITL scan: no tasks require human steps. Safe to deploy standalone: yes (15.1 keeps the default of 10 and only overrides when set).

### Decision Log

- Pool: an explicit env var wins over `connection_limit`, and the effective size is logged at start, so a stale URL parameter can be overridden from the chart instead of a secret edit.
- `blocked-summary` totals and groupings still cover every blocked item (the contract of the tool), so the work is cut by narrowing reads and caching, not by honouring `limit` alone.
- All five tasks high priority at the requester's request.

## Pass 7 — 2026-12-21 — specs 1

### Prod pool setting (second target repo)

Task 15.1 adds `SHIPWRIGHT_TASK_STORE_POOL_MAX` and the chart value `taskStore.pool.max`. Prod's pool is stuck at 2 because its database URL carries `connection_limit=2`; the env var takes precedence over that parameter, so no secret edit is needed. This pass adds the prod values change in the deployment repo as task 16.1.

Capacity check from the requester: the Cloud SQL instance allows 100 connections and the total stayed under 50 on 2026-12-21, so raising the task store from 2 to 10 (8 more) fits.

| Task | Repo | Title | Depends on | Cx | Model | Hrs | Priority |
|---|---|---|---|---|---|---|---|
| 16.1 | app-vitals/vitals-os | fix: raise the prod task-store pg pool to 10 | 15.1 | 1 | haiku | 1 | high |

Ordering: a plain dependency edge on 15.1 (merged), not `@released`. Tasks in `app-vitals/shipwright` showed `deployedAt` but no `releasedAt` when checked, so the `@released` gate could not be confirmed and was dropped. This is safe: the chart ignores an unknown value, so 16.1 can merge first and has no effect until the chart version that contains 15.1 is pinned in the gitops repo (the existing bump automation; the pin is not part of this task). The pool changes only after that pin lands and the task store restarts.

HITL scan: no tasks require human steps in the repo. After the pin lands, a person should confirm the pool max in the task-store startup log.

### Decision Log

- Pool 10: matches pg's default and the code's documented expectation; leaves more than 40 connections of headroom on the instance.
- Plain edge instead of `@released` (see above).
