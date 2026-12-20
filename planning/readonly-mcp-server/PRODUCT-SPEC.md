# Read-Only MCP Server — Product Specification

**Date**: 2026-12-18
**Session**: readonly-mcp-server
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Shipwright has an MCP server that was built in July 2026 and never used. This spec replaces
its tool surface with a small, hand-written, read-only set of tools designed around the
questions a maintainer actually asks about a running deployment: what is the status of my
sessions and their tasks, is something blocked and why, and for any metric Shipwright
records, what is it now, did it go up or down, and why. The server gains a sign-in that
Claude's connectors accept, so it can be added to Claude as a custom connector. It never
writes: there is no create, update or delete tool, and its upstream credentials cannot write
either.

The CI image build and the Helm chart (behind `mcpServer.enabled`, default off) are kept.
The generated tools, the generator script and the deny list are removed.

## Problem Statement

1. **The current tools were generated from the task-store API, not designed for a use.**
   `mcp-server/src/generated-tools.ts` holds 38 of the 91 API operations, was last fully
   regenerated in July and has been hand-patched since. A deny list
   (`mcp-server/src/tool-allowlist.ts`) cuts those down to 12 exposed tools. A plain
   regenerate today would newly expose about 20 tools, including ones that create, fire and
   delete system crons.
2. **It can write.** Four of the 12 tools create or update tasks and pull request records.
   The intended use is asking questions; nothing should be changeable through it.
3. **It cannot answer the questions that matter.** It talks only to the task store. Rates
   and trends (Perfect PR, command adherence, reviewers, CI, coverage) live in the metrics
   service and the admin API, and no tool reaches them. "Has the dev-task adherence rate
   gone up or down in the last week, and why?" has no answer through it.
4. **The reads it does have are incomplete.** `tasks_list` and `sessions_list` have no
   cursor, so they return the first page only. Multi-repo filters are sent comma-joined, but
   the API wants repeated parameters, so only single-repo filters work. There is no account
   filter and no owner filter.
5. **Claude cannot connect to it.** It accepts one static bearer token. Claude's custom
   connectors sign in with OAuth (authorization code with PKCE, discovered from a `401` and
   two metadata documents). The repo has no OAuth server code.
6. **The metrics routes cannot be narrowed or compared.** No JSON route under `/metrics`
   takes a repo filter. The adherence route has no time buckets, no per-command filter and no
   comparison with an earlier period. The reasons for skipped steps exist only as a CSV
   export that refuses API keys.

## Users & Context

- **Dave and Dan, as maintainers and operators**: ask from Claude (chat, voice or Claude
  Code) how sessions, tasks and metrics stand, for everything or for one account, one repo
  or only their own sessions. Often asked while away from a screen, so answers must be
  short, complete and state what they cover.
- **Agents with read access** (optional, in-cluster): read the same answers with a service
  token. They get no more than a signed-in admin gets.

No tool changes anything. A person or agent who wants to act on an answer uses the existing
commands and consoles.

## The questions this server must answer

These come from the maintainer's own list (Dec 18). Each is an acceptance test for the whole
spec; the last section repeats them as success criteria.

1. What is the status of my sessions? All sessions, and only the ones assigned to me (by my
   sign-in email).
2. What is the status of the tasks in a session? Is the session blocked, on what, and why?
3. The same, for one account only (for example one client's account), or one repo.
4. For any metric Shipwright records, whether a dashboard graphs it or not: what is it for a
   period?
5. Has the dev-task (or patch, or review) adherence rate gone up or down in the last week?
6. If it went down: why? Which steps, which repos, agents or instruction versions, and what
   reasons were recorded?
7. What is the Perfect PR ("golden path") rate, its trend, and which PRs missed and on which
   part?
8. Review findings grouped by severity and category over time (once the one-shot-evidence
   spec has landed; see "Depends on").

## What exists today (keep, change, remove)

- **Keep**: the `mcp-server` workspace, its Hono app, `/health`, Streamable HTTP at `/mcp`,
  the Dockerfile, the `mcp-server` entry in `release.yml`, the chart templates behind
  `mcpServer.enabled`, the network policy entry.
- **Change**: the tool surface, the upstream clients, auth, the chart values and env, the
  docs, the tests that pin 38 generated and 12 exposed tools.
- **Remove**: `mcp-server/src/generated-tools.ts`, `mcp-server/src/tool-allowlist.ts`,
  `scripts/generate-mcp-tools.ts`, the `generate:mcp-tools` package script, and every write
  tool.
- **Already there upstream (do not rebuild)**: read-only task-store tokens (GET, HEAD and
  OPTIONS only, anything else is 403); `accountId` on every task-store row and
  `?accountId=` on its list routes for admin tokens; `?owner=<email>` on sessions and tasks;
  the session rollup (`state`, `waitingSince`, `waitingTasks`, `counts`); block fields and
  block episodes; the Perfect PR verdict and its parts on each PR; `/metrics/*` JSON routes
  with `preset` or `from`/`to` and `accountId`; `METRICS_API_KEYS` bearer auth on the
  metrics service; the admin adherence summary the metrics service already passes through.

---

## Features

### Feature 1: A hand-written, read-only tool registry

**Priority**: High
**Description**: Replace the generated tools and the deny list with a registry of tools
written by hand, each one read-only by construction.

**User Stories**:
- As a maintainer, I want the server to expose only tools someone chose to expose, so that
  an API change can never add a tool by accident.
- As a maintainer, I want it to be impossible for the server to change data, so that I can
  connect it without worrying what a model might call.

**Requirements**:
- One module per tool under `mcp-server/src/tools/`, and one registry file that lists them.
  A tool that is not in the registry does not exist. There is no deny list and no generator.
- Each tool declares: name, a description written for a model (what it answers, when to use
  it, what its numbers mean), a Zod input schema, and a handler. Every tool is registered
  with the MCP annotation `readOnlyHint: true`.
- Upstream access goes through two clients, `TaskStoreReader` and `MetricsReader`, whose only
  method is `get(path, query)`. Neither has a way to send another HTTP method. Array
  parameters (`repo`, `org`) are sent as repeated parameters.
- Common inputs, with the same names and meaning on every tool that takes them:
  - `account`: an account id or its exact name (case-insensitive). Omitted means every
    account the caller may see. An unknown or ambiguous value is an error that lists the
    valid names.
  - `repo`: one or more `org/repo`.
  - `owner`: an email, or the word `me` for the signed-in user.
  - `from` / `to` (dates) or `period` (`today`, `7d`, `30d`, `90d`), in the deployment's
    reporting time zone, as the metrics routes define them.
  - `limit` (default 25, at most 100) and `cursor` on list tools.
- Every result uses one envelope: `data`; `filters` as applied (with the account's id and
  name resolved, and the resolved period dates); `asOf`; for lists `total`, `returned`,
  `nextCursor`; and `notes`, a list of plain sentences for anything the reader must know
  (for example "owner lookup was unavailable, so this list is not filtered by owner", or
  "severity is recorded from <date> on").
- A filter a tool cannot honour is an error, never silently ignored. A tool must not return
  an unfiltered answer to a filtered question.
- Results are sized for a model: list tools return a fixed, documented set of fields per row
  (not the raw upstream row), and a tool result is capped at a documented size with
  `truncated: true` and a note when the cap is hit.
- Upstream failures become a tool error that names the upstream and the status, with no
  token, header or internal host name in the text.
- The MCP transport runs without server-held session state, so a restart or a second
  replica does not break a connected client.
- The server name reported to clients is `shipwright`, with the package version.

**Acceptance Criteria**:
- [ ] `tools/list` returns exactly the tools in the registry, each with `readOnlyHint: true`; a test compares the list with a checked-in snapshot of names
- [ ] A test walks every tool handler with a recording fetch and fails if any request uses a method other than GET
- [ ] `generated-tools.ts`, `tool-allowlist.ts`, `scripts/generate-mcp-tools.ts` and the `generate:mcp-tools` script no longer exist; no test pins a count of generated tools
- [ ] A call with `repo: ["a/x", "b/y"]` sends `repo=a/x&repo=b/y` upstream
- [ ] A call with an unknown `account` returns an error listing valid account names and makes no data request
- [ ] Two sequential requests to `/mcp` served by two separate app instances both succeed (no in-memory session needed)

**Technical Considerations**: Keep the low-level SDK `Server` already in
`mcp-server/src/mcp-server.ts` or move to the SDK's higher-level server, whichever makes Zod
schemas and annotations simplest; the SDK version in `package.json` supports both. The
field sets per row are part of each tool's contract and are covered by the drift test in
Feature 11.

**Source Map**:
- `app-vitals/shipwright`: `mcp-server/src/tools/` (new) — one module per tool, `registry.ts`
- `app-vitals/shipwright`: `mcp-server/src/upstream/` (new) — `TaskStoreReader`, `MetricsReader`
- `app-vitals/shipwright`: `mcp-server/src/mcp-server.ts`, `mcp-server/src/http-transport.ts`, `mcp-server/src/index.ts`, `mcp-server/src/main.ts` — wire the registry, stateless transport
- `app-vitals/shipwright`: `mcp-server/src/tool-caller.ts`, `mcp-server/src/generated-tools.ts`, `mcp-server/src/tool-allowlist.ts` and their tests — remove
- `app-vitals/shipwright`: `scripts/generate-mcp-tools.ts`, root `package.json` — remove the generator

**Testing Strategy**: Layer: unit for the readers and envelope; smoke for `tools/list` and
`tools/call` over HTTP with a fake upstream.

---

### Feature 2: Sessions and tasks

**Priority**: High
**Description**: Tools that answer how sessions and their tasks stand, for everything, one
account, one repo, or the signed-in user's own sessions.

**User Stories**:
- As a maintainer, I want an overview of sessions and which are waiting on a person, so that
  I know where I am needed.
- As a maintainer, I want only the sessions assigned to me, so that I can ask "what's on my
  plate" without naming them.
- As a maintainer, I want to ask why one session is blocked and get the tasks and reasons.

**Requirements**:
- `whoami`: the signed-in identity (email, whether platform admin), the accounts the caller
  may see (id and name), the server version, and which optional data is available (quality
  metrics on or off; which one-shot-evidence fields are present).
- `accounts_list`: id and name of each account the caller may see.
- `sessions_list`: filters `account`, `repo`, `owner`, `state` (`waiting`, `active`,
  `closed`, `all`; default open sessions, as the API defaults), `q`. Each row: slug, title,
  account (id and name), state, waiting since, last activity, task counts (total, open,
  closed), repos, and waiting tasks (id, kind `hitl` | `blocked` | `pr_blocked`, title). The
  result opens with a count per state for the same filters.
- `session_get` (slug, optional `account`): the rollup above, plus a count of its tasks per
  status, every task that is not finished (id, title, status, assignee, `hitl`, block reason
  and code, blocked since, what it is blocked by, linked PR), its PRs (number, state, review
  state, blocked flag and reason, Perfect PR verdict when merged), and its documents (spec
  and plan, with dates). When the same slug exists in several accounts and no `account` is
  given, the error lists the accounts.
- `tasks_list`: filters `session`, `account`, `repo`, `owner`, `state` (`open`, `in_progress`,
  `ready`, `blocked`, `closed`), `status`, `hitl`, `blockedReasonCode`, `updatedSince`. Rows
  carry id, title, session, repo, status, block fields, linked PR. Filters the task store does
  not support (`blockedReasonCode`) are applied by the MCP server after paging, with the
  result cap and `truncated` note.
- `task_get` (id): the task, its events in order, its block episodes, dependencies and what
  blocks it, and its linked PR.
- `blocked_overview`: filters `account`, `repo`, `owner`, `session`. Returns blocked tasks
  and blocked PRs grouped by reason code, by session and by repo, with counts and the oldest
  first, and the block-episode summary for the period (how long things stay blocked). It
  follows upstream pages itself until it has everything or hits a documented cap, and says
  so when capped.
- `owner: "me"` resolves to the signed-in email and uses the API's `?owner=<email>` filter.
  With the service token (Feature 8) `me` is an error that says to pass an email.
- The task store reports when it could not resolve an owner filter: session and task list
  responses gain an additive field (for example `ownerLookup: "ok" | "unavailable"`). Today
  an unavailable lookup silently matches nothing; the tools must turn that into a note, not
  into "you have no sessions".

**Acceptance Criteria**:
- [ ] With fixtures in two accounts, `sessions_list` with `account` set to one account's name returns only that account's sessions and `filters.account` shows its id and name
- [ ] `sessions_list` with `owner: "me"` sends `owner=<signed-in email>`; with the service token it returns the documented error
- [ ] `session_get` for a session with one blocked task and one HITL task returns both under waiting tasks with their reason text and code
- [ ] `tasks_list` with `session` and `state: "blocked"` returns only that session's blocked tasks, and follows `nextCursor` across pages
- [ ] When the task store answers `ownerLookup: "unavailable"`, the tool result carries a note and does not claim the list is filtered
- [ ] `blocked_overview` groups by `blockedReasonCode` and lists the oldest block first

**Technical Considerations**: All data comes from existing task-store GET routes
(`/sessions`, `/sessions/{slug}`, `/tasks`, `/tasks/{id}`, `/tasks/{id}/events`, `/prs`,
`/block-episodes`, `/block-episodes/summary`). The only task-store change is the additive
`ownerLookup` field. Account names come from the metrics service (Feature 4), cached for a
few minutes.

**Source Map**:
- `app-vitals/shipwright`: `mcp-server/src/tools/` — `whoami`, `accounts-list`, `sessions-list`, `session-get`, `tasks-list`, `task-get`, `blocked-overview`
- `app-vitals/shipwright`: `task-store/src/routes/sessions.ts`, `task-store/src/routes/tasks.ts`, `task-store/src/owner-sync.ts`, `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — `ownerLookup` field
- `app-vitals/shipwright`: `task-store/src/session-rollup.ts`, `task-store/src/routes/block-episodes.ts` — read only, for field meanings

**Testing Strategy**: Layer: smoke for each tool against a fake task store; integration for
the `ownerLookup` field against Postgres.

---

### Feature 3: Pull requests and their Perfect PR verdict

**Priority**: High
**Description**: Tools that show how PRs stand and, for a merged PR, whether it was a
Perfect PR and which part missed.

**User Stories**:
- As a maintainer, I want to look up one PR and see its review, CI and verdict in one
  answer, so that I can see why it missed.

**Requirements**:
- `prs_list`: filters `account`, `repo`, `session`, `state`, `reviewState`, `blocked`,
  `origin`, `verdict` (`perfect`, `missed`), `updatedSince`. `verdict` and `session` are applied
  by the MCP server after paging, with the result cap and `truncated` note. Rows: repo and number, title,
  state, phase, review state, blocked flag and reason, origin, verdict outcome and missed
  parts, dates.
- `pr_get` (`org/repo#number`): the PR, its linked task and session, its verdict with each
  part (commits, CI, review) and the evaluated time, commits at open and at merge, its review
  passes (per reviewer: type, model, returned, survived, posted, verdict), its findings
  (title, file, reviewers, verified, posted; plus severity, category, confidence and outcome
  when recorded), its CI results (workflow, first and final conclusion, attempts, flake or
  real, failed jobs), and its events in order.
- `session` filtering on PRs uses the PR's linked tasks. Until the hard PR-to-task link from
  one-shot-evidence exists, the tool joins on repo and PR number and says so in a note.

**Acceptance Criteria**:
- [ ] `pr_get` for a merged PR with a failed CI part returns verdict `missed`, `missedParts` containing `ci`, and the CI results that explain it
- [ ] `prs_list` with `verdict: "missed"` and a `repo` returns only missed PRs of that repo
- [ ] Fields that one-shot-evidence adds are returned when present and omitted with a note when absent

**Technical Considerations**: Existing routes: `/prs`, `/prs/{id}`, `/prs/{id}/events`,
`/prs/{id}/ci-results`, `/prs/{id}/review-passes`, `/review-findings`.

**Source Map**:
- `app-vitals/shipwright`: `mcp-server/src/tools/` — `prs-list`, `pr-get`
- `app-vitals/shipwright`: `task-store/src/routes/prs.ts`, `task-store/src/pr-verdict.ts` — read only, for field meanings

**Testing Strategy**: Layer: smoke against a fake task store with fixture PRs.

---

### Feature 4: Filters, time buckets and comparison on the metrics routes

**Priority**: High
**Description**: Make the metrics service's JSON routes answer for one repo, one account
and one period against another, so the connector and the dashboard give the same numbers.

**User Stories**:
- As a maintainer, I want any rate for one account or one repo, so that I can look at one
  client's work alone.
- As a maintainer, I want this week against last week in one answer, so that "up or down"
  is a fact the service computed, not something a model worked out.

**Requirements**:
- Every JSON data route under `/metrics` keeps `accountId` and gains `repo` (repeatable)
  wherever its underlying records carry a repo. Routes whose data has no repo reject `repo`
  with a 400 that says so.
- Routes that return a rate or a count gain `compare=previous`: the response adds the same
  figures for the period of equal length immediately before, and the change (absolute, and
  relative where the base is not zero).
- Routes that have a trend accept `groupBy=day|week`; weeks are Monday-anchored, as the
  Perfect PR trend is today.
- `GET /metrics/accounts`: id and name of each account the caller may see (the list the
  dashboard's account picker uses).
- `GET /metrics/me`: for a session-cookie caller, the user id, email, whether platform
  admin, and allowed accounts. For an API-key caller with `userId=`, the same facts for that
  user. This is what the sign-in in Feature 8 uses; the metrics service already resolves all
  of it for the dashboard.
- API-key callers keep seeing all accounts, as today. Nothing here changes who may read
  what on the dashboard.
- Each response's `meta` states the filters applied (account, repos, period, comparison
  period), so a caller can repeat them back.

**Acceptance Criteria**:
- [ ] `/metrics/quality/perfect-pr?repo=a/x` counts only PRs of `a/x`; the same call without `repo` counts all; the sum over each repo equals the total
- [ ] `/metrics/summary?preset=7d&compare=previous` returns both periods and the change for each figure
- [ ] A route with no repo dimension answers 400 to `?repo=`
- [ ] `/metrics/accounts` with an API key returns every account; with an owner's session cookie returns only theirs
- [ ] `/metrics/me` with a valid session cookie returns the email and admin flag; with no credentials returns 401
- [ ] The route authorization sweep test still passes, with a declared policy for each new route

**Technical Considerations**: The provider already narrows by account; `repo` is passed
through to the task-store queries the same way. `compare=previous` is a second call of the
same provider function with shifted dates, merged in the route. Quality routes stay behind
the Quality tab switch and keep answering 404 when it is off; the tools turn that into a
plain "quality metrics are switched off on this deployment".

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts`, `metrics/src/lib/api-schemas.ts` — params, new routes
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts`, `metrics/src/lib/task-store-client.ts`, `metrics/src/metrics-provider.ts` — repo filter, comparison
- `app-vitals/shipwright`: `metrics/src/lib/allowed-accounts.ts`, `metrics/src/lib/accounts-client.ts`, `metrics/src/lib/session-middleware.ts` — `/metrics/accounts`, `/metrics/me`
- `app-vitals/shipwright`: `docs/metrics.md` — document the params and routes

**Testing Strategy**: Layer: smoke for routes with the fixture provider; integration for the
repo filter against the task-store client.

---

### Feature 5: A catalog of every metric, and tools to read them

**Priority**: High
**Description**: One list of every metric Shipwright records, graphed or not, and tools
that read any of them with the common filters.

**User Stories**:
- As a maintainer, I want to ask "what do we measure?" and get the full list, so that I
  know what I can ask.
- As a maintainer, I want any metric on that list for a period, an account and a repo, with
  the change from the period before.

**Requirements**:
- A catalog in the server: one entry per metric with id, title, a one-paragraph meaning
  (what counts, what does not, for example "unknown parts never count as a miss"), unit,
  upstream route, which filters and buckets it supports, whether a dashboard graphs it, and
  what it depends on (Quality tab switch, a one-shot-evidence field).
- The catalog covers at least: operations summary, trends, features, merged PRs, coverage,
  PR outcomes, system crons, readiness; quality status, Perfect PR (rate, parts, strict,
  weekly trend), stages, reviewers, sibling usefulness, adherence, back-to-the-plan; and the
  recorded-but-not-graphed families: block episodes, CI results, verification checks, gate
  events, review-pass summary, review findings, cron runs, and run cost, tokens and duration
  per command and agent.
- Run cost, tokens and duration get a JSON route in the metrics service
  (`GET /metrics/runs/summary`, by command, agent and day, with the common filters), fed by
  the admin API's run records, since no JSON route serves them today.
- `metrics_catalog`: returns the catalog, optionally filtered by a search word.
- `metric_get` (`metric` id, common filters, `groupBy`, `compare`): returns the metric's
  figures, the comparison when asked, and the catalog entry's meaning alongside.
- `perfect_pr`: the Perfect PR rate, each part's pass rate, the weekly trend, the split by
  repo, by account and (when recorded) by entry point, and the list of PRs that missed in
  the period with the part they missed on. This is a named tool because it is the main
  metric; it reads the same routes `metric_get` would.
- A coverage test: every JSON data route the metrics service registers, and every
  `*/summary` GET route of the task store, is either in the catalog or on a short
  checked-in list named "not exposed, because" with a reason per entry. A new route that is
  in neither fails CI.

**Acceptance Criteria**:
- [ ] `metrics_catalog` lists every family named above, each with meaning, filters and its graphed flag
- [ ] `metric_get` for the Perfect PR rate with `period: "7d"`, `account`, `repo` and `compare: "previous"` calls the metrics route with those filters and returns both periods and the change
- [ ] `metric_get` with a filter the metric does not support returns an error naming the filters it does support
- [ ] `perfect_pr` returns the missed PRs of the period with their missed parts
- [ ] The coverage test fails when a new JSON route is registered in the metrics app without a catalog entry or an exclusion
- [ ] `/metrics/runs/summary` returns runs, cost, tokens and duration per command for a period and honours `accountId`

**Technical Considerations**: The metrics app already keeps a list of every registered route
and its policy (`enumerateRoutes`), which the coverage test can read in process. Families
whose summary lives in the task store are read from the task store directly; the catalog
entry names the upstream.

**Source Map**:
- `app-vitals/shipwright`: `mcp-server/src/catalog/` (new) — entries and the exclusion list
- `app-vitals/shipwright`: `mcp-server/src/tools/` — `metrics-catalog`, `metric-get`, `perfect-pr`
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/lib/admin-metrics-client.ts` — `/metrics/runs/summary`
- `app-vitals/shipwright`: `admin/src/coding/agents-api-coding.ts` — run summary read for the metrics service
- `app-vitals/shipwright`: `task-store/src/routes/` (`block-episodes.ts`, `ci-result-reads.ts`, `verification-checks.ts`, `gate-events.ts`, `review-pass-summary.ts`, `cron-runs.ts`) — read only

**Testing Strategy**: Layer: unit for the catalog and the coverage test; smoke for the tools
and the new route.

---

### Feature 6: Adherence over time, and why it moved

**Priority**: High
**Description**: Answer "has the adherence rate for a command gone up or down, and why"
with figures the service computes.

**User Stories**:
- As a maintainer, I want the dev-task adherence rate per week, so that I can see the
  direction.
- As a maintainer, when it has gone down, I want to know which steps were skipped more,
  where, and what reasons the runs gave, so that I know what to fix upstream.

**Requirements**:
- `GET /metrics/quality/adherence/trend`: per command (`dev-task`, `patch`, `review`), per
  bucket (`day` or `week`): runs, adherent runs, not-judged runs, the rate, and per required
  step the followed, skipped and unmeasured counts. Filters: account, repo, `command`,
  `agent`.
- `GET /metrics/quality/adherence/compare`: for one command and two periods (default: the
  period given and the one before it), returns:
  - the rate and run counts for each period and the change;
  - per step: skipped share in each period and the change, ordered by how much each step
    contributed to the overall change;
  - the same rates split by repo, by agent, by command variant (A/B), and by plugin version
    when recorded, so a drop that sits in one repo or one instruction version is visible;
  - for the steps that got worse: the recorded reasons grouped by source (verification
    check, gate, task blocked, run skip, task skip, self-reported, docs skip) with counts,
    the share of skipped steps with no reason recorded, and up to ten example runs (run id,
    started at, repo, PR or task, step, reason);
  - `enoughData: false`, with the counts, when either period has fewer runs than a
    configurable minimum (default 20), so a swing on a handful of runs is not reported as a
    trend.
- `GET /metrics/quality/adherence/skipped`: the rows the skipped-steps CSV export serves,
  as JSON, with the common filters and paging, readable with an API key.
- `GET /metrics/quality/adherence/runs`: the per-item lookup (all runs for one task or PR,
  with each step's result, proof kind and reason), readable with an API key.
- The admin API provides whatever these four need beyond the existing summary: time
  buckets, `command`, `repo` and `agent` filters, and the per-dimension split. The reads are
  open to the same callers as the existing adherence summary.
- Tools: `adherence_trend`, `adherence_explain` (wraps compare; its description tells the
  model to report `enoughData: false` as "not enough runs to say"), `adherence_skipped`,
  `adherence_run`.
- `adherence_explain` returns facts, not a verdict. It never states a cause the data does
  not show; when most skipped steps have no recorded reason it says that, with the share.

**Acceptance Criteria**:
- [ ] With fixture runs where week 2 has a lower dev-task rate than week 1, `/metrics/quality/adherence/trend?command=dev-task&groupBy=week` returns two buckets with the right rates
- [ ] `/metrics/quality/adherence/compare` on the same fixtures names the step with the largest change first and returns its reasons grouped by source
- [ ] When the drop sits in one repo in the fixtures, the by-repo split shows it in that repo and not in the others
- [ ] With 5 runs in a period and the default minimum, the response has `enoughData: false`
- [ ] `/metrics/quality/adherence/skipped` with an API key returns JSON rows; the CSV export's own access rule is unchanged
- [ ] `adherence_explain` over a fake metrics upstream returns the compare payload inside the standard envelope with the filters applied

**Technical Considerations**: The skipped-steps CSV already joins run id, start time, repo,
PR number, step, reason and reason source, so the run-level data exists; this feature adds
grouping and JSON. Plugin version per run comes from one-shot-evidence Feature 6 and is
omitted with a note until then. Step contribution is the change in that step's skipped
count per run, a plain subtraction; no statistics beyond the minimum-runs guard.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts`, `admin/src/coding/dev-task-adherence-reasons.ts`, `admin/src/coding/agents-api-coding.ts` — buckets, filters, split, reads
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/lib/admin-metrics-client.ts`, `metrics/src/schemas.ts`, `metrics/src/export-routes.ts` — the four routes, shared row builder with the CSV
- `app-vitals/shipwright`: `mcp-server/src/tools/` — `adherence-trend`, `adherence-explain`, `adherence-skipped`, `adherence-run`
- `app-vitals/shipwright`: `docs/metrics.md` — document the routes

**Testing Strategy**: Layer: unit for bucketing, contribution ordering and the minimum-runs
guard; integration for the admin reads against Postgres; smoke for routes and tools.

---

### Feature 7: Review findings over time

**Priority**: Medium
**Description**: Group review findings by severity, category, reviewer and outcome over
time. Depends on the one-shot-evidence spec for severity, category and outcome.

**User Stories**:
- As a maintainer, I want a month of findings counted by category and severity per week, so
  that I can see which kinds of mistake recur.

**Requirements**:
- `GET /review-findings/summary` in the task store: counts grouped by any of `severity`,
  `category`, `reviewer`, `outcome`, `repo`, and by `day` or `week`, with `from`, `to`,
  `repo` and `accountId`. Null values are their own group named `not recorded`.
- `review_findings` tool: the summary with the common filters, plus an optional list of the
  findings behind one group (title, file, PR, reviewer, severity, category, outcome), paged.
- Before one-shot-evidence lands, grouping by reviewer, repo and week works; grouping by
  severity, category or outcome returns the single group `not recorded` and a note that says
  from which date these are recorded.

**Acceptance Criteria**:
- [ ] With fixture findings carrying severity and category, the summary grouped by `category` and `week` returns the right counts per week
- [ ] Findings with null severity are counted under `not recorded`
- [ ] `accountId` and `repo` narrow the counts; an agent token still sees only its own account and repos
- [ ] The tool's note names the first date with recorded severity when older rows are in range

**Technical Considerations**: `GET /review-findings` already lists findings with `repo`,
`from`, `to`, `accountId` and a cursor; the summary is a grouped count over the same scope.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/routes/review-findings.ts`, `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — summary route
- `app-vitals/shipwright`: `mcp-server/src/tools/` — `review-findings`
- `app-vitals/shipwright`: `mcp-server/src/catalog/` — entry with its dependency

**Testing Strategy**: Layer: integration for the grouped count against Postgres; smoke for
the tool.

---

### Feature 8: Sign-in that Claude's connectors accept

**Priority**: High
**Description**: Add OAuth 2.1 (authorization code with PKCE) to the server so it can be
added to Claude as a custom connector, with the person signing in through the admin sign-in
they already use.

**User Stories**:
- As a maintainer, I want to add the server to Claude by pasting its URL and signing in,
  with no token to copy.
- As a maintainer, I want "my sessions" to mean the sessions of the person signed in.

**Requirements**:
- An unauthenticated request to `/mcp` gets `401` with
  `WWW-Authenticate: Bearer resource_metadata="<public URL>/.well-known/oauth-protected-resource/mcp"`.
- Protected resource metadata (RFC 9728) at that path and at
  `/.well-known/oauth-protected-resource`: `resource` equal to the public MCP URL exactly,
  `authorization_servers` with this server as the only entry.
- Authorization server metadata (RFC 8414) at `/.well-known/oauth-authorization-server`:
  authorization, token and registration endpoints under `/mcp/oauth/`, `response_types`
  `code`, grants `authorization_code` and `refresh_token`,
  `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported:
  ["none"]`.
- Dynamic client registration that stores nothing: the returned `client_id` is a signed
  value that carries the registered redirect URIs. Redirect URIs are accepted only from an
  allow list: Claude's hosted callback, and loopback (`http://localhost/callback`,
  `http://127.0.0.1/callback`, any port) for Claude Code. The list has a default taken from
  Claude's connector documentation at implementation time and can be extended by
  configuration.
- The authorize endpoint asks the metrics service who the browser's session belongs to
  (`GET /metrics/me` with the request's cookie forwarded). No session: redirect to the admin
  sign-in with a return address back to the authorize request. Signed in but not a platform
  admin: a plain page that says access is limited to platform admins. Otherwise a consent
  page that names the client and the email and says the access is read-only, with Allow and
  Cancel. Allow issues a code bound to the PKCE challenge, the client and the redirect URI,
  valid for 60 seconds.
- The authorize request survives the sign-in round trip without relying on the admin
  sign-in keeping a query string: before redirecting, the server parks the request's
  parameters in a short-lived signed cookie and returns to a fixed path
  (`/mcp/oauth/resume`) that picks them up.
- The token endpoint accepts `application/x-www-form-urlencoded`, checks the PKCE verifier,
  and issues an access token (1 hour) and a refresh token (30 days). A refresh issues a new
  pair. On every refresh the server checks the refresh token's email against the admin
  allowlist (`SHIPWRIGHT_ADMIN_ALLOWED_EMAILS`, comma-separated, trimmed, compared
  case-insensitively: the rule the admin UI applies when it renews a session). The metrics
  service is not used for this check, because `/metrics/me?userId=` with an API key never
  reports a platform admin. If the email is not on the list, or if the refresh token is
  expired or malformed, the answer is `invalid_grant`. With OAuth on and no allowlist
  configured the server refuses to start. The list is never logged.
- Tokens are signed values (HS256). The signing key is derived (HKDF, with a label unique to
  this server) from a dedicated signing key secret (`SHIPWRIGHT_MCP_SERVER_SIGNING_KEY`), not
  the admin session secret, so a compromised MCP server cannot mint an admin session and a
  token cannot be used as an admin session cookie or the other way round.
  Access tokens carry the user id, email, the admin flag and the resource as audience, and
  are rejected for any other audience.
- An optional service token (`SHIPWRIGHT_MCP_SERVER_TOKEN`) stays for in-cluster and local
  callers. It maps to a service identity that sees what a platform admin sees and has no
  email. OAuth is on when the public URL and the signing key are configured. With
  neither OAuth nor the service token configured, the server refuses to start, as today.
- v1 access is platform admins only. Other users are refused at sign-in.
- Endpoints answer well inside Claude's limits (10 seconds; 30 for refresh). The email is
  never written to logs; logs carry the user id.

**Acceptance Criteria**:
- [ ] A request to `/mcp` with no credentials returns 401 with the `WWW-Authenticate` header pointing at the resource metadata; both metadata documents validate against the fields listed above
- [ ] An end-to-end test drives register, authorize (with a fake metrics `/metrics/me` answering as an admin), token and an authenticated `tools/list`, using the MCP SDK's client-side OAuth helpers
- [ ] Authorize with no session redirects to the admin sign-in with a return address; with a non-admin session returns the refusal page and no code
- [ ] After the sign-in redirect returns to `/mcp/oauth/resume`, the original client, redirect URI, state and PKCE challenge are restored from the signed cookie; a tampered or expired cookie is rejected
- [ ] A token request with a wrong PKCE verifier, a reused or expired code, or a redirect URI outside the allow list is rejected
- [ ] A refresh for an email not on the allowlist (after trimming and case-folding) returns `invalid_grant`; one on it succeeds
- [ ] With OAuth on and no allowlist the server refuses to start, and the allowlist never appears in logs or errors
- [ ] An access token with another audience, an admin session cookie presented as a bearer token, and an expired token are each rejected with 401
- [ ] With the service token set and OAuth unset, the bearer path works and `owner: "me"` is refused

**Technical Considerations**: The requirements above follow Claude's connector
authentication documentation as read on 2026-12-18 (a copy dated 2026-10-28). The first
implementation task re-reads the current documentation and adjusts details (callback URLs,
metadata fields, client registration method) before coding. Claude also supports client ID
metadata documents; registration that stores nothing was chosen because it needs no
outbound fetch from the server. Without storage, a rotated refresh token cannot be
revoked before it expires; see Resolved Decisions. The edge in front of the server must let
`/mcp`, `/mcp/oauth/*` and the two `/.well-known/oauth-*` paths through without its own
sign-in, because Claude's servers call them; this spec documents that requirement and the
chart support for it (Feature 10).

**Source Map**:
- `app-vitals/shipwright`: `mcp-server/src/oauth/` (new) — metadata, register, authorize, token, signing, consent page
- `app-vitals/shipwright`: `mcp-server/src/auth.ts`, `mcp-server/src/index.ts`, `mcp-server/src/main.ts` — bearer check for both token kinds, 401 header, config
- `app-vitals/shipwright`: `metrics/src/lib/session-middleware.ts` — read only, for the sign-in redirect convention
- `app-vitals/shipwright`: `docs/mcp-tools.md`, `docs/deploy-kubernetes-networking.md` — how to connect, which paths must be reachable

**Testing Strategy**: Layer: unit for signing, PKCE and redirect checks; smoke for each
endpoint; one end-to-end test with the SDK client against the app in process. No test needs
a real Claude client or a live deployment.

---

### Feature 9: Upstream credentials that cannot write

**Priority**: High
**Description**: Give the server a read-only task-store token and a metrics API key through
configuration alone, so no person has to mint a token by hand.

**User Stories**:
- As an operator, I want the server's own credentials to be read-only, so that "no writes"
  holds even if the server has a bug.
- As an operator, I want to supply those credentials as secret values at deploy time, so
  that nobody calls a token API by hand.

**Requirements**:
- The task store seeds a read-only token at start from a new environment variable
  (`TASK_STORE_SEED_READONLY_TOKEN`): read-only, all accounts, with its own label. It
  follows the same rotate-on-change behaviour as the existing admin seed, but seeding one
  never revokes the other.
- The server reads `SHIPWRIGHT_TASK_STORE_URL`, `SHIPWRIGHT_TASK_STORE_TOKEN`,
  `SHIPWRIGHT_METRICS_URL` and `SHIPWRIGHT_METRICS_API_KEY`. At start it checks the
  task-store token with one read; if a write-capable token is supplied it logs a warning
  that names the risk (it does not refuse, so local setups keep working).
- The metrics service needs no change for the key itself: an entry in `METRICS_API_KEYS`
  already authenticates a bearer caller.
- Neither credential is ever returned by a tool, logged, or included in an error.

**Acceptance Criteria**:
- [ ] With `TASK_STORE_SEED_READONLY_TOKEN` set, a GET with that token succeeds and a POST returns 403
- [ ] Changing the read-only seed revokes the previous read-only seed and leaves the admin seed valid; and the reverse
- [ ] The server starts with both upstream variables set and fails with a clear message when one is missing
- [ ] A test asserts that tool errors from a failing upstream contain neither token

**Technical Considerations**: `task-store/src/main.ts` already seeds an admin token from
`TASK_STORE_SEED_ADMIN_TOKEN` through `tokenService.seed`, which revokes other tokens with
the same label; the read-only seed needs its own label for that reason.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/main.ts`, `task-store/src/token-service.ts` — read-only seed
- `app-vitals/shipwright`: `mcp-server/src/main.ts`, `mcp-server/src/upstream/` — config and start check
- `app-vitals/shipwright`: `docs/configuration-agent.md`, `site/src/data/config-vars.ts` — document the variables

**Testing Strategy**: Layer: integration for the seed against Postgres; unit for config.

---

### Feature 10: Chart, release and exposure

**Priority**: High
**Description**: Make the chart able to run the new server, with its sign-in reachable from
outside, still off by default.

**User Stories**:
- As an operator, I want to turn the server on with values alone, so that enabling it is one
  reviewed change.

**Requirements**:
- `mcpServer` values gain: `publicUrl`, `metricsUrl`, the metrics API key reference, the
  signing key secret reference, and an `oauth.enabled` switch. `auth.existingSecret` keeps
  working; the service token becomes optional. `mcpServer.enabled` stays `false` by default.
- The deployment template passes the new environment variables and fails the render with a
  clear message when `oauth.enabled` is true and `publicUrl` or the signing key secret reference
  is missing.
- When the chart renders its own gateway routes, `mcpServer.expose.enabled` adds rules for
  `/mcp`, `/mcp/oauth` and the two `/.well-known/oauth-*` paths to the server. Deployments
  that route at their own edge use the documented path list instead.
- Network policy: when exposed, the gateway may reach the server; the server may reach the
  metrics service; the metrics service accepts the server as a peer.
- `chart-release.yml` also triggers on `mcp-server-v*` tags, so a server release reaches a
  chart release without a person tagging anything.
- The values comment that calls exposure "a separate, human decision outside this chart" is
  replaced by the `expose` switch and its documentation.
- The preview environment and the chart's example values keep rendering.

**Acceptance Criteria**:
- [ ] Chart unit tests cover: default render has no server; enabled with OAuth renders the new env; OAuth enabled without `publicUrl` fails with the message; `expose.enabled` adds the four path rules
- [ ] The network policy test shows the gateway, server and metrics peers when exposed
- [ ] `chart-release.yml` lists `mcp-server-v*`; the workflow's own test script passes
- [ ] Every file under the chart's examples still renders

**Technical Considerations**: These are edits to chart templates, values, tests and a
workflow file. No task installs, upgrades or applies anything to a cluster. The workflow
edit adds a tag pattern only and introduces no new secret.

**Source Map**:
- `app-vitals/shipwright`: `charts/shipwright/values.yaml`, `charts/shipwright/templates/mcp-server-deployment.yaml`, `charts/shipwright/templates/httproute.yaml`, `charts/shipwright/templates/service-networkpolicy.yaml`, `charts/shipwright/tests/` — values, env, routes, policy, tests
- `app-vitals/shipwright`: `.github/workflows/chart-release.yml`, `.github/workflows/test-chart-release.sh` — tag trigger
- `app-vitals/shipwright`: `docs/deploy-kubernetes-networking.md`, `docs/architecture.md` — exposure and the new upstream

**Testing Strategy**: Layer: chart unit tests and the existing render checks.

---

### Feature 11: Tool reference and drift tests

**Priority**: Medium
**Description**: Keep the tool reference and the tools themselves true as the upstream APIs
change.

**User Stories**:
- As a maintainer, I want CI to fail when an API change would break a tool, so that the
  server does not go stale again.

**Requirements**:
- `docs/mcp-tools.md` is generated from the registry (name, description, inputs, the row
  fields each tool returns, an example question per tool). `scripts/generate-mcp-docs.ts`
  keeps its name and command, reads the registry instead of the generated tools, and CI
  fails when the checked-in file is out of date.
- A contract test: for every tool, each upstream route and query parameter it uses exists
  in the task store's checked-in API description or in the metrics app's registered routes,
  and each row field it returns exists in the upstream response schema. Renaming or removing
  one upstream fails this test in the same PR.
- The docs gain a short "questions you can ask" page section mapping the eight questions in
  this spec to tools.
- Other specs' tasks that say "regenerate the MCP tool reference" keep working: the command
  still exists and is a no-op when no tool changed.

**Acceptance Criteria**:
- [ ] Running the docs generator on a clean checkout produces no diff; CI fails on a stale file
- [ ] Removing a parameter a tool uses from the task-store API description makes the contract test fail and name the tool
- [ ] `docs/mcp-tools.md` lists every registry tool and no other

**Technical Considerations**: The task store's API description is checked in
(`task-store/openapi.json`); the metrics app's routes can be listed in process.

**Source Map**:
- `app-vitals/shipwright`: `scripts/generate-mcp-docs.ts`, `docs/mcp-tools.md` — generate from the registry
- `app-vitals/shipwright`: `mcp-server/src/contract.unit.test.ts` (new) — contract test
- `app-vitals/shipwright`: `.github/workflows/ci.yml` — stale-docs check, if not already covered

**Testing Strategy**: Layer: unit.

---

## Depends on: one-shot-evidence

The one-shot-evidence session (plan and first tasks open on Dec 18) adds data this server
should show. This spec does not repeat that work. The server reads each field when it is
present and says "not recorded before <date>" when it is not:

- Finding severity, category and confidence; finding outcome and thread id (Features 3, 7).
- Entry point and the hard task link on a PR; the by-entry-point grouping (Features 3, 5).
- Counts of skipped steps with and without a reason; the `selfReported` proof kind; the ten
  newly measured steps (Feature 6).
- Plugin version on each run (Feature 6, the by-version split).
- Criteria coverage on a finding (Features 3, 7).

Nothing here blocks on it: every feature ships and is tested without those fields, using
fixtures for both the present and absent cases.

## Human steps

Planned so that the plan session and the loop need no person for anything in this repo:

- **In this repo: none.** Every feature is code, chart, workflow or docs edits with automated
  tests. Nothing needs a secret created, a console click, a cluster command or a look at
  live data. Images and the chart are released by the existing workflows on merge.
- **Outside this repo, once, after release** (covered by a separate deployment spec in the
  private deployment repo, not by this session):
  1. Apply the infrastructure change that creates the three generated secrets (the read-only
     task-store token, the metrics API key and the MCP server signing key). This is the one manual infrastructure step.
  2. Add the server to Claude as a custom connector (paste the URL, sign in). Only a person
     with a Claude account can do this.
  3. Ask the eight questions once against the live deployment and confirm the answers.

## Guidance for the plan session

So that no task is flagged as a human task by mistake:

- Edits to files under `charts/`, `.github/workflows/` and `docs/` are ordinary code tasks
  with a real diff and automated checks (chart unit tests, the workflow test script). No
  task runs `helm`, `kubectl` or `terraform`, pushes an image, or touches a cluster.
- No task creates, rotates or reads a real secret. Tokens in tests are fixture strings. The
  workflow change adds a tag pattern and no `secrets.*` reference.
- No task verifies against a live deployment or a real Claude client. The OAuth flow is
  verified end to end in process with the SDK's client helpers; upstreams are fakes or the
  fixture provider.
- No task touches `.claude/`.
- If a task appears to need a person, the plan should instead split out the code part and
  record the human part under "Human steps" above for the deployment spec.

## Technical Constraints

- Read-only at three levels: no write tool exists; the upstream clients can only GET; the
  upstream credentials are read-only (task store) or read-scoped by route (metrics).
- No new datastore. The server holds no state that must survive a restart.
- Additive changes only to the task-store and metrics APIs; existing callers, the
  dashboard, CSV exports and their access rules are unchanged.
- The metrics dashboard and the connector must give the same number for the same filters,
  because both read the same routes.
- Account scoping follows the existing rules: admin tokens and API keys see all accounts and
  may narrow; nothing in this spec lets a caller see an account it could not see before.
- This repo is public: plans, task text, branches, commits, fixtures and docs use generic
  account, repo and host names. No client name, private host name or deployment detail
  appears in them. No email address is written into any spec, plan, PR title or PR body.
- New environment variables are documented where the configuration reference requires it.
- The server stays off by default in the chart.

## Scope

**In Scope**:
- The read-only tool registry and its 17 tools; removal of the generated tools, generator
  and deny list.
- Metrics and admin API additions: repo filter, comparison, buckets, accounts and identity
  routes, run summary, adherence trend, compare, skipped and per-run JSON.
- Task-store additions: read-only seed token, `ownerLookup` field, findings summary.
- OAuth sign-in for Claude connectors; optional service token.
- Chart values, routes, network policy, chart-release trigger, docs, drift tests.

**Out of Scope**:
- Any tool that writes, including unblock, retry, claim, comment or cron fire.
- Deploying to any environment (separate deployment spec, private repo).
- New dashboard charts; the dashboard may adopt the new routes later.
- Access for account owners and members (v1 is platform admins only).
- An owner filter on rates: PR and run records carry no owner, so `owner` applies to
  sessions, tasks and the blocked overview only.
- Free-form querying (SQL or arbitrary API paths) through the server.
- Analysis by a model inside the server. The server returns computed facts; the client
  model writes the sentence.
- Listing the connector in a public directory.

## Priorities & Sequence

1. Feature 1 first; every tool builds on it. Feature 9 can run in parallel.
2. Features 2 and 3 next (task store only): they answer questions 1 to 3 and can ship while
   the metrics work proceeds.
3. Feature 4, then Features 5 and 6, which need its filters and comparison.
4. Feature 8 any time after Feature 1; it needs `/metrics/me` from Feature 4.
5. Feature 10 after Features 8 and 9, since it wires their configuration.
6. Feature 11 last, once the tool list is stable. Feature 7 whenever convenient; its
   severity and category groups fill in when one-shot-evidence lands.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1. Tool registry | unit + smoke | readers and envelope are pure; `tools/list` and `tools/call` over HTTP with a fake upstream |
| 2. Sessions and tasks | smoke + integration | tools against a fake task store; `ownerLookup` against Postgres |
| 3. Pull requests | smoke | field mapping over fixture PRs |
| 4. Metrics filters and comparison | smoke + integration | routes with the fixture provider; repo filter through the task-store client |
| 5. Catalog and metric tools | unit + smoke | catalog coverage test; tools and the run summary route |
| 6. Adherence trend and why | unit + integration + smoke | bucketing and ordering are pure; admin reads against Postgres |
| 7. Review findings | integration + smoke | grouped count over stored rows |
| 8. Sign-in | unit + smoke + one end-to-end | signing and PKCE are pure; full flow in process with the SDK client |
| 9. Read-only credentials | integration + unit | seed token against Postgres; config checks |
| 10. Chart and release | chart unit tests | render and policy assertions, workflow test script |
| 11. Reference and drift | unit | generated docs and contract test |

## Resolved Decisions

- **Redesign, not repair**: remove the generated tools and deny list; keep the image build
  and the chart behind its flag. — Rationale: the maintainer's decision on Dec 18; the
  generated surface cannot answer the questions and exposes writes.
- **Read-only, with no exceptions**: no write or delete tool, and credentials that cannot
  write. — Rationale: the maintainer's words: "There should be no writes, no write or
  delete."
- **Stay a separate service**: the server keeps its own workspace and image and reads the
  task store and the metrics service. — Rationale: matches what was agreed; the alternative
  of mounting `/mcp` inside the metrics service would save one deployment but tie a public
  sign-in surface to the dashboard. _(Can be revisited before plan-session.)_
- **Rates come from the metrics service, never recomputed in the server**. — Rationale: one
  definition of each number; the dashboard and the connector cannot disagree.
- **"Why" is computed facts, not a model's opinion**: the compare route returns steps,
  splits, reasons and examples, plus an explicit not-enough-data flag. — Rationale: the
  goal is empirical evidence; a small-sample swing must not be reported as a trend.
- **Sign-in is OAuth built into the server, reusing the existing admin sign-in**. —
  Rationale: Claude's connectors need OAuth; reusing the admin session adds no identity
  provider; it adds one dedicated signing key secret, never the admin session secret. _(Can be revisited before plan-session.)_
- **Client registration stores nothing; refresh tokens cannot be revoked early**: a refresh
  token stays valid until it expires (30 days) or the user stops being an admin, whichever
  comes first; rotating the signing key revokes everything at once. — Rationale: avoids
  a datastore for a read-only tool used by a few admins. _(Can be revisited before
  plan-session.)_
- **v1 is platform admins only**. — Rationale: the upstream credentials see every account;
  per-account access needs per-user scoping that is not worth building before there is a
  second kind of user. _(Can be revisited before plan-session.)_
- **Account filter by id or name**: resolved through the accounts list; default is all
  accounts the caller may see, always stated in the answer. — Rationale: people say the
  account's name; the stored field is `accountId`.
- **"My sessions" uses the sign-in email and the API's owner filter**. — Rationale: the
  filter exists; the server only supplies the email.
- **Keep an optional service token**. — Rationale: local use, tests and in-cluster agents
  need a non-interactive way in. _(Can be revisited before plan-session.)_
- **Run cost and tokens are included**. — Rationale: "any type of metric we're capturing,
  whether we're graphing or not"; no JSON route serves them today. _(Can be revisited
  before plan-session.)_
- **Minimum runs for a trend claim: 20 per period, configurable**. — Rationale: a default
  is needed; the right number will be clearer after a month of data. _(Can be revisited
  before plan-session.)_

## Success Criteria

- From Claude, with the connector added and signed in, each of these gets a correct answer
  that states its filters and its as-of time:
  1. "What's the status of my sessions?" and "Give me an overview of all sessions."
  2. "Is session X blocked, and why?" with the tasks and reasons.
  3. "Show only account A's sessions" and "only repo R's".
  4. "What do we measure?" and "What was metric M last week for account A?"
  5. "Has the dev-task adherence rate gone up or down in the last week?"
  6. "Why did it go down?" with steps, where, reasons and examples, or "not enough runs to
     say".
  7. "What's our Perfect PR rate, and which PRs missed last week?"
  8. "Group last month's review findings by category and severity" (after one-shot-evidence).
- For the same filters, a number from the connector equals the number on the dashboard.
- No request the server sends upstream uses a method other than GET, and a write attempted
  with its task-store token is refused by the task store.
- CI fails when an upstream API change would break a tool or when a new metrics route is
  neither in the catalog nor excluded with a reason.
- The plan session produces no human task for this repo.
