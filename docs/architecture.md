# Architecture

> How Shipwright Harness is structured: four sequenced artifacts (plugin → metrics → agent → task-store) plus supporting services and surfaces, all MIT, all local-first.

## Overview

Shipwright Harness is the open-source autonomous delivery system in your own environment. It ships as four artifacts, built and sequenced **A → B → C → D**, each independently runnable and depending on **no external platform service**:

| Phase | Artifact | Directory | What it is |
|---|---|---|---|
| **A** | **Plugin** (the system) | `plugins/shipwright/` | The Claude Code plugin users `/plugin install` — commands, skills, agents, scripts for the full delivery loop. Repo-agnostic. |
| **B** | **Metrics dashboard** | `metrics/` | Hono service: backend-agnostic `MetricsProvider` JSON endpoints + a server-rendered dashboard. Two modes: fixtures (offline), taskstore (live task-store + admin APIs). |
| **C** | **Shipwright agent** | `agent/` + `admin/` | Hono service + Prisma store (in `@shipwright/admin`); a thin autonomous runner: pick next ready task → build → ship PR → forward metrics. |
| **D** | **Task store service** | `task-store/` | Postgres-backed task queue, PR tracking, and scoped tokens. Prisma schema (`task-store/prisma/schema.prisma`) defines `Task`, `PullRequest`, `PrFinding`, `CoverageSnapshot`, `ReadinessSnapshot`, `Session`, `PlanDocument`, `SystemCronDefinition`, `TaskToken` and related models; re-exported as `@shipwright/task-store` for use by plugin scripts and agent services. Replaces the JSON file fallback. |

The hard architectural rule: **no new coupling.** The plugin stays repo-agnostic; the metrics service and the agent each stand alone. Everything runs offline by default (fixtures / injected doubles / scratch queue); live external calls happen only when an env var explicitly enables them.

## A — Plugin

The plugin drives the delivery loop: **spec → plan → execute → review → merge**. It is repo-agnostic — it runs its commands against *any* repository, and this repo is both its source and a codebase it ships against.

Key surfaces (see `plugins/shipwright/README.md` and `plugins/shipwright/CLAUDE.md` for the full command/skill catalog):

- **Commands** — there is no `commands/` directory. Its entry points (`prd`, `plan-session`, `hitl`, `unblock`, `research-docs`, `dev-task`, `review`, `patch`, `merge`, `research`, and more) are now skills, each under `skills/<name>/SKILL.md`, and are still invoked as `/shipwright:<name>`.
- **Skills** (`skills/`) — autonomous behaviors including `prd`, `plan-session`, `hitl`, `unblock`, `research-docs`, `pull-requests`, `review-staged`, `duplication-scan`, `duplication-fix`, `entropy-scan`, `entropy-fix`, `environments-scan`, `environments-fix`, `agent-readiness`, `security-scan`, `security-fix`, `investigate-stuck`, `learning-capture`, `task-store`, `test-readiness`, and `test-debt`. The five-phase test-readiness pipeline (`test-inventory` → `test-design` → `test-migration` → `test-roadmap` → `test-fix`) is also skills, each with its own `skills/<name>/SKILL.md`; the former command wrappers were merged into these skills and deleted.
- **Scripts** (`scripts/`) — the task-store adapters, precheck scripts for each cron (`check-learn-dream.ts`, etc.), and supporting tooling.
- **References** (`references/`) — schemas and recipes (`doc-refresh-recipe.md`, `reviews-schema.md`, `principles.md`, …).

`dev-task`, `command`, `review`, `patch`, and `merge` are item-addressed executors, not self-discovering
standalone crons: each requires an explicit target (a task id for `dev-task` and `command`; an
`org/repo#number` PR for the other three) and does no candidate scanning of its own.
Candidate selection for the loop-driven phases — `dev-task`, `plan-session`, `command` (`/shipwright:dev-command`, opt-in via the `shipwright-command` cron toggle), `review`, `patch`, and `merge` — happens once, upstream, in the Shipwright agent's `shipwright-loop`
cron (artifact **C** — see [agent.md](./agent.md)), which is the sole supported driver for
these phases; it merges candidates from `agent/src`'s per-phase qualification
functions and dispatches the winning item's command with its id/PR embedded directly in the
prompt. The `plan-session` phase (PDR-4.1) and the `merge` phase (MPD-1.3) are the newest additions and both are gated behind opt-in toggles in the agent manifest. The `plan-session` phase
is dispatched as `/shipwright:plan-session {repo} {session} --autonomous {task-id}`; it ships disabled and is
double-gated behind the `SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED` env var on top of its
cron toggle. The `merge` phase is dispatched as `/shipwright:merge {org/repo}#{prNumber}`. A human can invoke any of these commands directly with an explicit target.

The `review` command performs dependency-risk-aware analysis on pull requests that modify dependency manifests (e.g., `package.json`, `Gemfile`), analyzing the nature and scope of version changes and producing a risk assessment that informs the review verdict — see `skills/review/SKILL.md` for details.

Plugin markdown is authored in `plugin-src/shipwright/` (the provider-neutral source tree) and generated into `plugins/shipwright/` by `bun run generate:plugin`; the mapping is in `plugin-src/plugin-gen.json`. Never edit the generated markdown directly. CI's drift gate reruns the generator and fails if the committed output is stale. See `plugins/shipwright/CLAUDE.md` for the authoring workflow.

The plugin is pure TypeScript with **no server, no database, and no external HTTP in production code** — only `unit` and `integration` test layers apply.

A repo or team can extend this loop with its own commands, skills, or scheduled automation — via a companion marketplace plugin and/or a custom cron — without forking `plugins/shipwright/`. See **[extending.md](./extending.md)**.

## B — Metrics dashboard

A Hono service that turns pipeline events into analytics. Two sets of read-only JSON endpoints: authenticated `/metrics/*` (summary, trends, features, merged-prs, coverage, pr-outcomes) and unauthenticated `/public/*` (summary, trends, features, merged-prs), plus session-gated `/dashboard` and public `/public/dashboard`. All served by a backend-agnostic `MetricsProvider` interface. The active backend is selected from env at startup: **fixtures** (offline) or **taskstore** (live task-store + admin APIs). See **[metrics.md](./metrics.md)**.

## C — Shipwright agent

A thin autonomous runner with a Prisma-backed store (PostgreSQL) and four HTTP surfaces: a machine-polled **runtime API** (`/agents/:id/config`, `/agents/:id/crons`), a human-facing **admin CRUD API** (`/agents` and `/agents/:id/...` for reading/updating agents and their envs, crons, tools, tokens, plugins — unified surface with runtime API, separate auth; agent *creation* is not on this API, it lives on the admin UI form `POST /admin/agents`), a server-rendered **admin UI** (`/admin/...` — login, agent list/detail, Slack provisioning, tasks), and a public **read-only task board** (`GET /public/tasks` — unauthenticated, scoped to a configurable repo, no mutations). See **[agent.md](./agent.md)**.

> The Dockerfile `ENTRYPOINT` is `bun run admin/src/main.ts`, Shipwright's composition root: it boots the platform admin from the registry package `@app-vitals/agent-admin` (which runs migrations and mounts all admin + runtime routes) with the coding extension (`admin/src/coding`). The agent process (`agent/src/index.ts`) wires the health server (dedicated port via `startHealthServer`), config/cron sync loops, the chat poll loop, and the Slack Bolt app. For a full agent startup sequence (env validation, config fetch, GitHub auth, mise, plugin install) the platform image's `ENTRYPOINT` runs `runtime/entrypoint-main.ts` (from `@app-vitals/agent-runtime`; `/app/runtime/entrypoint-main.ts` in the image), which starts the health server in-process before setup and then spawns `index.ts`; this one-shot boot call to `setupGitHubAuth()` handles credentials available at pod start. `index.ts`'s config-sync loop (60s tick) also retries Slack and GitHub auth setup (via `startSlackIfPossible()` and `startGitHubAuthIfPossible()`), so credentials arriving after boot (e.g. installed via the admin UI after the pod started) become active without a pod restart. Implemented surfaces: the admin CRUD API, the admin UI, the runtime API, and the Prisma store (all from `@app-vitals/agent-admin` — AGR-4.2) plus the coding admin extension (`admin/src/coding`), the Slack event handler (`slack.ts`), the cron runtime (`cron-handler.ts`), and the chat poll loop (`chat-poller.ts`, enabled by `SHIPWRIGHT_CHAT_SERVICE_URL` + `SHIPWRIGHT_CHAT_SERVICE_TOKEN`).

## D — Task store service

Postgres-backed task queue, PR tracking, coverage snapshots, repo cron runs, patrol findings, planning documents (a registry of spec/plan files; their PR status and planned-ness are derived on read, never stored), system-cron definitions, and scoped tokens (`@shipwright/task-store`). The Hono app is composed from injected services by `createTaskStoreApp` (`task-store/src/app.ts`); `/health` and `/health/ready` are unauthenticated (liveness and readiness probes, respectively), everything else requires a bearer token.

### Layering rule

Business logic and authorization live in the task-store **services**; every other surface is a thin adapter over them.

- **Services own the rules.** Services decide who may see or change what (account scope, repo scope, ownership) and validate input, so a caller cannot reach a record by going around a route. This holds for every `Principal`-taking method listed below.
- **`Principal` is required.** Every service method that reads or writes a caller-visible record takes a `Principal` as its first argument (`task-store/src/access-policy.ts`): `agentId`, `repos` (`null` unrestricted, `[]` scoped-but-unknown and so restrictive, or a list) and `accountId` (`null` unrestricted), with no default. This holds for the `TaskService` list reads (`list`, `listReady`, `listBlocked`, `distinct`, which take the Principal first and derive the agent and repo scope and the account scope from it) and for the `TaskService` record methods (`get`, `create`, `update`, `remove`, `claim`, `heartbeat`, `complete`, `fail`, `release`, `bulk`, `markMergedByPr`, `recordSkip`, `resetSkip`, `unblock`, `recordClosingMessage`, `recordGate`, `getEvents`), which check account, repo scope and ownership themselves, and for `reapStale`, which requires an unrestricted principal. `TaskTokenService` (`create`, `list`, `update`, `revoke`) and `SystemCronService` (`list`, `create`, `update`, `setEnabled`, `delete`, `fire`, `lastTrigger`, `recentTriggers`) take one too; their writes are admin-only, so an agent principal gets `403`. `ReviewPassService` (`record`, `list`, `setGithubReviewId`) takes one too and checks the parent PR's scope itself with `assertCanAccessPullRequest`, so a direct call is scope-safe; `listReviewPassesUnscoped` is the unscoped read, used only by PR expansion after the PR's access check. `CiResultReadService`, `ReviewFindingSummaryService` and `ReviewPassSummaryService` take one too and scope their reads by its `accountId` and `repos`; their routes pass `principalFromContext(c)` and build no scope inline. `PullRequestService.claimNext` takes the `Principal` alone, and its account filter is `principal.accountId`. `SessionPlanService` passes the caller's `Principal` on to `TaskService.bulk`, so repo scope is enforced there. Every route-reachable `PullRequestService` method takes a `Principal` (`list`, `get`, `listCiResults`, `update`, `patch`, `claim`, `claimNext`, `census`, `getCensusCursor`, `heartbeat`, `complete`, `release`, `recordSkip`, `resetSkip`, `unblock`, `recordGate`, `recordClosingMessage`, `appendFinding`, `getEvents`); there is no Principal-free twin. The PR repo and account rule (`assertCanAccessPullRequest` in `task-store/src/access-policy.ts`) runs inside those methods and masks with 404 "pr not found", so a direct service call enforces scope without the route's prior load. The claim, claim-next and census rules (repo format and scope, `claimedBy`/`agentId` pinning, no-access account) also live in the service. New methods follow the contract. The route layer builds it from the authenticated token with `principalFromContext`; an admin token yields the unrestricted `SYSTEM_PRINCIPAL`, an agent token a scoped one (missing scope fails closed). A scoped principal never widens itself: a filter such as `scopeAgentIds` sent by a non-admin is a `400`.
- **Opt-out is explicit.** Internal callers with no token (crons, reapers, other services) pass `SYSTEM_PRINCIPAL` by name. The stale-claim reaper (`reapStale`) and the session-retention reaper go through the service layer this way, with no direct Prisma writes. It is the only unrestricted `Principal`; nothing else constructs one, so every unrestricted call to a `Principal`-taking method is greppable and reviewable.
- **Routes and MCP tools are thin adapters.** They parse and validate the request shape, call a service, and shape the response. They hold no scope or ownership rules and do not filter results after the fact. A filter a caller needs (for example `blockedReasonCode` on `GET /tasks`, `verdict`, `session` and `blocked=false` on `GET /prs`, `subjectKind` and `subjectId` on `GET /block-episodes`) is added as a query parameter the store applies, so `total` and `nextCursor` stay exact. Single reads take the same scope: `GET /tasks/:id` accepts the admin-only `scopeAgentIds` and `scopeRepos`, and `GET /prs/:id` the admin-only `scopeRepos`, so a detail page asks the store instead of re-implementing the list's visibility rule; an out-of-scope record answers the same `404` as a missing one, and an agent token that sends them gets a `400`. The create, bulk and plan paths stamp the account inside `TaskService` and `SessionPlanService`, not in the route. See [task-store.md](./task-store.md), [task-store-pr-tracking.md](./task-store-pr-tracking.md) and [task-store-telemetry.md](./task-store-telemetry.md) for the parameters.
- **`mcp-server` is an HTTP client of task-store.** It never imports services or the database; it calls the task-store HTTP API with its own bearer token, so the same policy applies to it as to any other client.
- **Authentication is default-deny.** The auth middleware covers every route; `GET /health` and `GET /health/ready` are the only public routes. A new public route must be added to the allowlist in `task-store/src/route-auth-sweep.smoke.test.ts` with a stated reason, and that test fails for any route that answers an unauthenticated request without being listed.
- **Layering guards.** Each is a source-text scanner exercised by its `layering-guard.unit.test.ts`, with a reviewed, commented, per-occurrence allowlist; a stale entry fails the guard. `task-store/src/layering-guard.ts` checks routes (no value import of the Prisma client, no `ForbiddenError` thrown, no `accountId` stamping or resolution: `resolveWriteAccountId`, `resolveAccountScope`, `c.get("accountId")`, assigning `.accountId`; the allowlist lists the places a route still names the account), services (`*-service.ts` take no optional, nullable or defaulted `principal` parameter) and request-path code (`SYSTEM_PRINCIPAL` appears only in `access-policy.ts`, the two reapers and test principal helpers). The same handler rule (no `ForbiddenError`, no literal 403, no direct Prisma use) is checked for the metrics handlers by `metrics/src/layering-guard.ts` and, for the admin coding handlers, by `admin/src/coding/layering-guard.ts`, whose allowlist still excuses a number of role gates and account comparisons in the `admin-ui-*.ts` page handlers (view-scope resolvers and account selector wiring) and whose `HANDLER_FILES` cover `agents-api-coding.ts` and the `admin-ui-*.ts` files that register routes; there it also fails on a role gate (`isAdmin` used as a condition, a role compared to a literal) and on a direct account, agent or email comparison. The MCP half is checked by `mcp-server/src/layering-guard.ts`: no post-fetch filtering of rows in tools (`.filter`, `.find`, `.some`, `.every`, `.reduce` and `for...of` over upstream rows) and no repeated upstream calls (an upstream read inside a loop or per-item callback, directly or through a file-local helper: page-follow and per-item lookup).

**The verdict anchor belongs to task-store (filter only).** A PR's quality anchor (`mergedAt`, or `verdictEvaluatedAt` for a PR closed without merge, and none without a verdict) is applied by the store through `GET /prs?verdictFrom=&verdictTo=` (see [task-store-pr-tracking.md](./task-store-pr-tracking.md)); `listQualityPrs` in `metrics/src/lib/task-store-client.ts` sends the range and is the only caller that relies on the store alone. `metrics` still keeps a second copy of the anchor, `qualityPrAnchor` in `metrics/src/lib/perfect-pr.ts`: `aggregatePerfectPrs` re-checks each row against the range with it, and the export path in `metrics/src/providers/task-store-provider.ts` pages by `updatedSince` and filters with it. The copies are not identical: the store matches only the `perfect`, `missed`, `blank` and `closed_without_merge` outcomes. A change to the store anchor (`task-store/src/pull-request-service.ts`) must be mirrored in `qualityPrAnchor`. Apart from that, only the filter lives in the store: the perfect-PR and other quality aggregates stay in `metrics`. Why they stay, and when to revisit, is in [metrics.md](./metrics.md#deferred-server-side-aggregates).

### The rule in metrics and the admin coding extension

The layering rule is not task-store only; the same shape holds in two other services. Each has its own caller type, because each has its own notion of scope.

- **Metrics: a required `Scope`.** Every `MetricsProvider` method takes a `Scope` (`{ account, repos }`, `metrics/src/metrics-provider.ts`) as its first argument; on `query` it is the `account` and `repos` of the query. Both fields are required, so a method added without a scope does not compile and nothing injects scope by rebinding methods. `undefined` means "keep the provider's own scope" (the repo-scoped public surface, internal view hops: `OWN_SCOPE`); a `repos` list can only narrow a repo-scoped provider, never widen it. Reads with no repo dimension (system crons, adherence, runs summary, readiness) use `accountOnly(account)`, and providers ignore `repos` there. The authorization policy (which account a caller may name, the `repo` filter validation) is applied once where the route builds the `Scope`; the routes parse and shape the response, and the provider passes the scope on to the task-store reads, which apply it. The parameters the routes accept are in [metrics.md](./metrics.md), including the perfect-PR route's `groupBy=repo|account`, `includeMissed` and `limit`.
- **Admin coding extension: `CodingPrincipal`.** Handlers in `admin/src/coding` decide on a `CodingPrincipal` (`admin/src/coding/coding-principal.ts`): `isAdmin`, the bearer `scope`, `callerEmail` (session) and `accountId` (owned account). It is built in one place by `codingPrincipalFromContext` from the platform auth middleware's context variables, mirroring task-store's `Principal`, and fails closed (`isAdmin` is true only for an admin bearer or session). Only the adherence handlers in `agents-api-coding.ts` build it so far; the `admin-ui-*.ts` page handlers still read the raw context variables (`c.var.isAdmin`, `c.var.userEmail`) and pass them to the view-scope and agent-access resolvers (`resolveRoleViewScope`, `scopeCanConfigureAgent`).
- **One shared adherence policy.** The adherence reads decide access in one place, `admin/src/coding/adherence-access-policy.ts`, on a `CodingPrincipal`: admin, platform-read and platform-ops callers may name any account (or none, meaning every account); anyone else is held to their own account, resolved from the session email, and a request naming another account is refused with `ForbiddenError`. The dev-task report stays admin-only, with one carve-out: the all-runs read (`itemRuns=all` without `itemId`, made by the metrics CSV export) also accepts a platform key. Routes call the policy; they do not restate it. The scope it resolves is an `AccountScope` (`admin/src/coding/account-scope.ts`): `{ kind: "account", accountId }` for one account, or the explicit `ALL_ACCOUNTS` for platform callers. Every adherence fetcher takes it as a required trailing argument, so a call that omits it does not compile and nothing reads every account by default.

All three share the intent of the rule: a required caller type with no default, and routes that adapt a request to it rather than carrying their own scope logic.

## MCP Server

A Model Context Protocol (MCP) server (`@shipwright/mcp-server`). It serves a hand-written registry of read-only tools (`mcp-server/src/tools/registry.ts`) over a stateless HTTP transport. The registry currently exposes identity tools (`whoami` and `accounts_list`, in `mcp-server/src/tools/identity-tools.ts`), session tools (`sessions_list` and `session_get`, in `mcp-server/src/tools/sessions.ts`), the pull-request tools `prs_list` and `pr_get` (in `mcp-server/src/tools/prs-list.ts` and `mcp-server/src/tools/pr-get.ts`), task tools: `tasks_list` (paged task listing with filters) and `task_get` (one task with its events, block episodes, dependencies, blockers and linked PR), defined in `mcp-server/src/tools/tasks.ts`, the metrics tools `metrics_catalog` and `metric_get` (in `mcp-server/src/tools/metrics-catalog.ts` and `mcp-server/src/tools/metric-get.ts`), the `perfect_pr` tool (Perfect PR rate, in `mcp-server/src/tools/perfect-pr.ts`), and the skill-adherence tools `adherence_trend`, `adherence_explain`, `adherence_skipped` and `adherence_run` (in `mcp-server/src/tools/adherence-tools.ts`), which read the metrics `/metrics/quality/adherence/*` routes.

The generated reference also opens with a "Questions you can ask" table mapping the eight maintainer questions (session and task status, blocked work, per-account or per-repo views, any metric, adherence trend and cause, Perfect PR, review findings) to tools, and the steps to add the server to Claude as a custom connector.

For the current tool-by-tool reference (name, description, HTTP method, path, parameters, body) — kept in sync automatically as tools are added or removed — see the generated **[mcp-tools.md](./mcp-tools.md)**. Regenerate it with `bun run generate:mcp-docs` after any change to the tool registry.

**Inbound auth (TSM-2.6):**

The HTTP entry point (`mcp-server/src/main.ts`) requires an inbound bearer token on every request except `/health` (which stays unauthenticated for Kubernetes liveness/readiness probes), the OAuth discovery documents, `POST /mcp/oauth/register` (RFC 7591 dynamic client registration, which clients call before they hold any credential; it is gated by the redirect allow list instead, and answers 503 when OAuth is not configured), and `POST /mcp/oauth/token` (form-urlencoded; `authorization_code` with PKCE S256 and `refresh_token` grants, issuing a 1-hour access token and a 30-day refresh token; authorization codes are single-use via an in-memory set that is per-process, and a refresh is refused with `invalid_grant` unless the token's email is on `SHIPWRIGHT_ADMIN_ALLOWED_EMAILS`; no upstream calls). This prevents unauthorized access to the tool proxy surface, since the server holds `SHIPWRIGHT_TASK_STORE_TOKEN` and proxies fully-authenticated calls into the task store on behalf of any connected client. Credentials: the optional service token `SHIPWRIGHT_MCP_SERVER_TOKEN` (service identity) and/or OAuth, on when `SHIPWRIGHT_MCP_SERVER_PUBLIC_URL` and `SHIPWRIGHT_MCP_SERVER_SIGNING_KEY` are both set (public discovery documents under `/.well-known/oauth-*`; an unauthenticated `/mcp` gets a 401 with `WWW-Authenticate: Bearer resource_metadata=...`). With neither configured the service fails closed and refuses to start. Bearer auth is enforced by `createMcpAuthMiddleware` (defined in `mcp-server/src/auth.ts`) and uses constant-time comparison to avoid leaking the secret's length or content via timing side channels.

**Transport:**

The server is transport-agnostic and supports two entry points:

- **Stdio** (`mcp-server/src/serve.ts`) — launches the server over stdin/stdout, the standard transport for MCP clients like Claude Code.
- **HTTP** (`mcp-server/src/main.ts`) — serves the MCP protocol over Streamable HTTP via `Bun.serve()`. The HTTP transport (`mcp-server/src/http-transport.ts`) is mounted on the Hono app at POST `/mcp` and is stateless: every POST builds a fresh server and transport (no session ID, no `mcp-session-id` header, JSON responses) and discards them once the response is produced, so any replica can serve any request. GET and DELETE `/mcp` answer 405. This enables remote MCP clients (e.g. Claude Desktop custom connectors, external applications) to communicate with the server without stdio. **Auth note:** stdio transport (direct process spawning) has no inbound auth gate — auth is only enforced on the HTTP entry point.

**Tool execution:**

Tool handlers read the task-store (and metrics) HTTP APIs through GET-only upstream readers. The upstream credentials (`SHIPWRIGHT_TASK_STORE_URL` and `SHIPWRIGHT_TASK_STORE_TOKEN`; `SHIPWRIGHT_METRICS_URL` and `SHIPWRIGHT_METRICS_API_KEY`) are read when a tool first uses that upstream (`contextFromEnv` in `mcp-server/src/tools/context.ts`), not at startup. Tools use bearer auth; the token is injected into all downstream requests.

**Start check:** before the HTTP entry point (`mcp-server/src/main.ts`) serves requests, it loads the upstream configuration (`mcp-server/src/config.ts`: `SHIPWRIGHT_TASK_STORE_URL` and `SHIPWRIGHT_TASK_STORE_TOKEN` required; `SHIPWRIGHT_METRICS_URL` and `SHIPWRIGHT_METRICS_API_KEY` optional as a pair until the chart supplies them) and makes one GET against each configured upstream (`mcp-server/src/start-check.ts`). A missing or invalid variable exits with code 78; a failed read exits with code 1. With no metrics variables set, the metrics check is skipped with a warning. The check names variables and upstreams only, never their values. If the task-store token cannot be shown to be read-only, the server logs a warning but still starts, since the server only reads.

**Discovery:**

The Hono app (`mcp-server/src/index.ts`) exposes a lightweight `GET /mcp/tools` endpoint for humans to inspect the tool catalog without speaking the MCP protocol. This endpoint is gated by the same bearer-auth middleware as all other routes (except `/health`, `POST /mcp/oauth/register` and `POST /mcp/oauth/token`), preventing unauthenticated enumeration of the server's capabilities.

## Chat Service

The chat service (web chat threads, messages, and scoped agent tokens) is hosted in the platform repo (`app-vitals/agent`) and published as the `ghcr.io/app-vitals/agent-chat` image; this repo's Helm chart deploys it (opt-in, `chat.enabled`). It owns three Prisma models (`ChatToken`, `Thread`, `Message`) on a **dedicated database** (`DATABASE_URL_SHIPWRIGHT_CHAT`). See [chat.md](chat.md) and [platform/chat-service.md](platform/chat-service.md).

## Supporting surfaces

| Surface | Directory | Notes |
|---|---|---|
| Marketing site | `site/` | Astro + Tailwind (**shipwrightharness.com**). **Not** a Bun workspace; Playwright smoke tests (`*.spec.ts`). |
| Brand system | `site/brand/` | Locked dark design system (`BRAND.md`, `tokens.json`) + CSS build + lint, consumed by `site/`. Root `brand/tokens.json` documents the metrics dashboard's palette. |
| Preview environment | `scripts/preview-env.ts`, `preview/canary/` | Throwaway full-stack cluster for CI (`task preview:up`, `task preview:canary`) using `charts/shipwright/examples/values-preview.yaml`. See [deploy-kubernetes-providers.md](./deploy-kubernetes-providers.md#preview-throwaway-ci-clusters). |
| Local state | `state/` | Git-ignored JSON fallback (local-only, used when the Postgres task-store service is unavailable) + cached review state. |

## Workspace layout

The repo is a Bun-workspaces monorepo with **go-task** (`Taskfile.yml`) as the single local entrypoint. Six workspaces — `plugins/shipwright`, `metrics`, `agent`, `admin`, `task-store`, `mcp-server` — are wired into the root `package.json`. The platform (runtime, admin, shared lib) lives in `app-vitals/agent` as the published `@app-vitals/agent-runtime`, `@app-vitals/agent-admin` and `@app-vitals/agent-lib` packages, each pinned to an exact version in every `package.json` that uses it and bumped by `.github/workflows/bump-agent.yml` when the platform releases (Renovate is the fallback). Code outside the platform (the coding extension, `agent/src/index.ts`, `agent/scripts`, root scripts, plugin scripts) imports platform modules only through their specifiers and `exports` maps, never relative paths (enforced by `agent/src/import-boundary.unit.test.ts`). `admin` is the `@shipwright/admin` workspace and holds only Shipwright's composition root (`main.ts`), the coding extension (`coding/*`), the composed OpenAPI spec and the Prisma CLI config; other workspaces import platform admin modules from `@app-vitals/agent-admin/*` and the Shipwright pieces from `@shipwright/admin/*`. The `site/` is intentionally excluded from the root `bun test` scan (its Playwright `*.spec.ts` files would crash Bun's runner).

```
shipwright/
├── plugins/shipwright/   A — the plugin (commands, skills, agents, scripts)
├── metrics/              B — provider-agnostic Hono service (fixtures / taskstore)
├── agent/                C — Shipwright agent runtime (entrypoint, cron, Slack, GitHub auth; src/runtime is @app-vitals/agent-runtime)
├── admin/                C — Admin service: CRUD API, admin UI, Prisma store (@shipwright/admin)
├── task-store/           D — Task queue service: Postgres + Prisma, exports @shipwright/task-store
├── mcp-server/           D — MCP server: serves read-only Model Context Protocol tools over the task-store and metrics APIs (hand-written registry)
├── site/                 marketing site (Astro, separate toolchain)
├── brand/                dashboard palette tokens (dark design system: site/brand/)
├── state/                local task-store / review-cache fallback
├── docs/                 this documentation
└── Taskfile.yml          single local entrypoint (task setup / ci / test / …)
```

## See also

- **[extending.md](./extending.md)** — extending Shipwright with a companion plugin and custom crons, without forking the plugin.
- **[behind-branches.md](./behind-branches.md)** — how `BEHIND` PRs are detected and updated by `patch`, and the strict-mode semantics behind it.
- **[testing.md](./testing.md)** — the five-layer test architecture and isolation contract.
- **[metrics.md](./metrics.md)** — metrics service API and dashboard.
- **[self-serve.md](./platform/self-serve.md)** — accounts, the open-signup setting, quota and tenant isolation.
- **[agent.md](./agent.md)** — Shipwright agent runtime + admin APIs and data model.
- **[mcp-tools.md](./mcp-tools.md)** — generated MCP server tool reference (questions you can ask, connector setup, per-tool inputs and row fields).
- **[configuration.md](./configuration.md)** — all configuration options: plugin env vars, agent env vars, and policy fields.
- `CLAUDE.md` — contributor conventions and the pre-public scrub rule.
