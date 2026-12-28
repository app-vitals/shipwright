# Plan: service-layer-consolidation

**Repo:** app-vitals/shipwright
**Session:** service-layer-consolidation

## Pass 1 — 2026-12-20 — no spec (verbal description)

### Context

Access rules and query logic have drifted out of the task-store service layer in two places:

- **HTTP routes** (`task-store/src/routes/{tasks,prs,sessions}.ts`, plus smaller files) hold ownership checks (`requireOwnership`), repo-scope checks (`validateRepo`, `validateCensusRepoScope`), admin-only rules (`scopeAgentIds`/`scopeRepos`), `claimedBy`/`assignee` pinning, account stamping, and field validation. Authentication is already default-deny (only `/health` and `/health/ready` are registered before `createBearerAuthMiddleware`), but authorization is per-handler and opt-in.
- **MCP tools** (`mcp-server/src/tools/`) post-filter and page client-side because the HTTP API lacks the capability: `blockedReasonCode` and `state=ready|blocked` limits in `tasks_list`; `verdict`, `session` and `blocked=false` in `prs_list`; episode subject filtering in `task_get`.

This reverses the `readonly-mcp-server` plan's task 3.5 decision ("no task-store change; filter `blockedReasonCode` on the MCP side"). `mcp-server` stays an HTTP client of task-store (no DB, no direct service import), so it picks up the rules through the API.

### Design

**Business logic.**
- New `Principal` type (agentId, repo scope, account scope) built by the existing bearer middleware from what it already stores (`agentId`, `repos`, `accountId`). Named `Principal` because `Caller` already exists in `@app-vitals/agent-lib/request-context` as a logging identity.
- New policy module (`task-store/src/access-policy.ts`): pure functions such as `canAccessTask`, `assertRepoInScope`, `assertAdmin`. The single place the rules are written.
- Services take `Principal` as a **required** argument and call the policy, so omitting it is a compile error (default-deny at the type level). Internal callers (crons, sweepers) pass an explicit `SYSTEM_PRINCIPAL`, a visible and greppable opt-out.
- Routes become parse input, call service, shape response. Parsing and shape validation stay at the edge; authorization and scoping move into services.
- Add the missing query capability to services and HTTP, additively: `blockedReasonCode` on tasks list and blocked; `verdict`, `session`, `blocked=false` on `GET /prs`; a subject filter on block-episodes. Existing callers see no change.

**Views/UX.** None.

**APIs.** Additive query params only. No response-shape changes, no removed params.

**DB.** None.

**Tests.** Policy module: unit. Services enforce rules: integration against Postgres (existing patterns). Routes: existing smoke tests must pass unchanged (behavior-preserving refactor). Route auth-coverage test fails when a route is neither authenticated nor on the public allowlist (pattern: `mcp-server/src/catalog/route-coverage.unit.test.ts`). MCP slimming: existing tool smoke tests with fake upstreams, updated to assert the new params are forwarded.

### Sequencing

1. Foundation (1.x) and the task-store service-layer pass (2.x to 5.x) start now; they do not touch `mcp-server/`.
2. Gate: 6.1 and 6.2 depend on the in-flight `readonly-mcp-server` tool tasks (3.6, 5.4, 6.5, 7.2, all `pr_open`), so the new tools land before being slimmed.
3. 7.1 docs after the refactors; 7.2 (optional layering guard) after 7.1.

### Breaking Change Safety

All HTTP changes are additive and the refactors preserve behavior. No renames or removals of consumed interfaces. Safe to deploy standalone: yes for every task. 6.1 and 6.2 depend on additive params shipping first (2.3, 3.3, 4.2).

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 1.1 | feat: add `Principal` type and access-policy module | Shared | 4 | 3 | sonnet | — |
| 1.2 | test: add route auth-coverage test | API | 2 | 2 | haiku | — |
| 2.1 | refactor: task single-record ops enforce ownership via `Principal` | API | 6 | 4 | sonnet | 1.1 |
| 2.2 | refactor: move task create/bulk/patch-by-PR scope and validation into `TaskService` | API | 6 | 4 | sonnet | 2.1 |
| 2.3 | feat: add `blockedReasonCode` filter and scoped list to tasks service and HTTP | API | 5 | 4 | sonnet | 2.2 |
| 3.1 | refactor: move PR repo-scope and claim rules into `PullRequestService` | API | 6 | 4 | sonnet | 1.1 |
| 3.2 | refactor: move PR patch and field validation into the service | API | 5 | 3 | sonnet | 3.1 |
| 3.3 | feat: add `verdict`, `session`, `blocked=false` filters to `GET /prs` | API | 5 | 3 | sonnet | 3.2 |
| 4.1 | refactor: move session and plan scope rules into the services | API | 6 | 4 | sonnet | 1.1 |
| 4.2 | feat: add a subject filter to the block-episodes list | API | 3 | 2 | haiku | 1.1 |
| 5.1 | refactor: remaining routes take `Principal` | API | 6 | 4 | sonnet | 1.1 |
| 6.1 | refactor: drop MCP-side task filtering in `tasks_list` | Shared | 4 | 3 | sonnet | 2.3, readonly-mcp-server-3.6 |
| 6.2 | refactor: drop MCP-side filtering in `prs_list` and `task_get` | Shared | 4 | 3 | sonnet | 3.3, 4.2, readonly-mcp-server-5.4, -6.5, -7.2 |
| 7.1 | docs: document the layering rule | CLI | 2 | 1 | haiku | 2.3, 3.3, 4.1, 4.2, 5.1 |
| 7.2 | test: add layering guard tests (optional) | Shared | 4 | 3 | sonnet | 7.1 |

### Dependency graph

```
[START]
  ├─ 1.1 ──┬─ 2.1 ─ 2.2 ─ 2.3 ───────────────┬─ 6.1 (also needs readonly-mcp-server-3.6)
  │        ├─ 3.1 ─ 3.2 ─ 3.3 ───────────────┤
  │        ├─ 4.1                            ├─ 6.2 (also needs readonly-mcp-server-5.4, 6.5, 7.2)
  │        ├─ 4.2 ───────────────────────────┘
  │        └─ 5.1
  └─ 1.2
  7.1 (needs 2.3, 3.3, 4.1, 4.2, 5.1) ─ 7.2
```

Task ids carry the `service-layer-consolidation-` prefix.

### Decision Log

- Policy placement: Dan chose a policy module plus middleware-built `Principal`, with services requiring it (over services-only or routes-call-policy).
- Layering guard (7.2): Dan chose to keep it.
- `blockedReasonCode` and the extra filters are additive; existing callers unchanged. `state=ready|blocked` stays unpaged by default: only an explicit `limit`/`cursor` opts in (no behavior change for current callers).
- Session slug `service-layer-consolidation`: derived from the request.
- Not carried: no spec file; the originating discussion is the spec.

## Pass 2 — 2026-12-20 — no spec (verbal description)

### Context

Pass 1 covered `task-store/` and the MCP slimming. A follow-up audit of the `metrics/` service and the `admin/` coding extension (`admin/src/coding/`) found the same shape of problem. Findings below were checked against the current tree for the anchors cited; everything else is stated in the task acceptance criteria as something the task must verify.

- **metrics:** `metrics/src/api.ts` rebinds about 14 optional provider methods through a `scoped()` wrapper to inject account and repo scope. A new provider method that is not added there silently skips scoping (fail-open). `/metrics/*` routes share a `metricsPolicy` whose `check` is a no-op; enforcement lives in the combined auth middleware plus the wrapper. The MCP `perfect_pr` tool fans out per repo and account and pages task-store `/prs` because the metrics perfect-PR route has no `groupBy` or missed-PR list.
- **admin:** `admin/src/coding/agents-api-coding.ts` holds the adherence access rule in a closure (`resolveAdherenceAccount`) used by six handlers, with a seventh handler re-implementing it inline (and differently). Routes are authenticated one `app.use("/agents/...")` at a time, so a new route without one is not protected at this layer (whether the parent platform app default-denies is unverified).

### Design

**Business logic.**
- metrics: replace the `scoped()` wrapper with an explicit, required `Scope {account, repos}` argument on every provider method, so a missing scope is a compile error. Give `/metrics/*` a real authorization policy instead of the no-op, and route bare `app.get` registrations through `registerWithAuthz`.
- admin: define a `CodingPrincipal` (isAdmin, scope, callerEmail, accountId) and a route-coverage test that fails when an `/agents/...` route lacks authentication. Extract one shared `AdherenceAccessPolicy` module used by all adherence handlers, reconciling the inline copy, with the existing carve-out pinned by tests.
- perfect-PR: add `groupBy=repo|account` and a missed-PR list to the metrics route (additive), then delete the MCP fan-out and paging.

**Views/UX.** None. **DB.** None.

**APIs.** One additive route capability (perfect-PR grouping and missed-PR list). All other changes are behavior-preserving; no behavior is tightened, so who can read what does not change.

**Tests.** Unit for the policy modules; smoke (in-process `app.request()`) for route coverage and the authorization sweep; existing smoke tests must pass unchanged.

### Sequencing

Metrics and admin streams are independent. 8.4 follows 8.3. 10.1 follows the layering doc (7.1) and the Pass 2 refactors.

### Breaking Change Safety

All additive or behavior-preserving. Safe to deploy standalone: yes for every task.

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 8.1 | refactor: required Scope argument on every metrics provider method | API | 6 | 4 | sonnet | — |
| 8.2 | refactor: real authorization policy and account-scope sweep for `/metrics/*` | API | 5 | 3 | sonnet | 8.1 |
| 8.3 | feat: add groupBy and missed-PR list to the perfect-PR route | API | 6 | 4 | sonnet | — |
| 8.4 | refactor: drop the MCP perfect_pr fan-out and paging | Shared | 4 | 3 | sonnet | 8.3 |
| 9.1 | feat: add CodingPrincipal and admin route-coverage test | API | 5 | 3 | sonnet | — |
| 9.2 | refactor: extract shared AdherenceAccessPolicy | API | 4 | 3 | sonnet | 9.1 |
| 10.1 | docs: extend the layering rule to metrics and admin | CLI | 2 | 1 | haiku | 7.1, 8.2, 9.2 |

### Decision Log

- Scope of Pass 2: Dan chose the five highest-value items (explicit Scope, metrics authz policy, CodingPrincipal plus coverage test, shared adherence policy, perfect-PR grouping) and deferred the merged-PRs aggregation move, shared range parsing, the declarative filter table, the `dev-task-adherence.ts` split and admin UI scope unification.
- 8.2 and 9.2 preserve who has access today; tightening is not part of this pass.
- Task ids continue at milestone 8 (Pass 1 ended at 7).

## Pass 3 — 2026-12-20 — no spec (verbal description)

### Context

After Pass 1 shipped, a verification audit of `task-store/` plus an audit of the remaining areas (admin renderers, agent reconcilers, plugin scripts, MCP tools, metrics client) found what is left. Findings come from read-only audits; the one checked directly is that `loadScopedPr` in `task-store/src/routes/prs.ts` still holds the PR repo and account access rule, and only four `PullRequestService` methods take a `Principal`. Each task's acceptance criteria require the implementer to confirm its own anchor before changing code.

Gaps this pass closes:
- `PullRequestService` is half-migrated: most reads and writes still take scope values, and the access rule sits in the route.
- `TaskService` lifecycle methods (`unblock`, `recordGate`, `recordClosingMessage`, `recordSkip`, `resetSkip`, `getEvents`) carry no `Principal` and rely on the route calling `get` first.
- `TokenService` and `SystemCronService` have their admin checks in the route.
- `session-plan-service.ts` passes `SYSTEM_PRINCIPAL` to `taskService.bulk` on a request path.
- `stale-claim-reaper.ts` and `session-retention-reaper.ts` use Prisma and raw SQL directly and duplicate lifecycle rules.
- Admin: adherence takes an optional trailing `accountId` (omitting it means unfiltered); task-state classification is reimplemented in a renderer and has drifted from `task-store/src/session-rollup.ts`; adherence facts truncate silently at 25 pages.
- MCP `sessions` re-derives counts and joins PRs one call at a time though `/prs?session=` now exists.
- The agent coding code builds its own task-store client in five or more files.

### Design

**Business logic.** Same rule as Pass 1: services own access rules and take a required `Principal` (task-store) or a required scope value (admin); routes, renderers and MCP tools parse, call and shape. Internal callers pass an explicit principal. **APIs.** Additive only: one new read endpoint for adherence facts. **DB.** None. **Views/UX.** None intended; the state-classifier task must list any case where the admin output would change.

**Tests.** Integration on services for each moved rule; existing smoke tests pass unchanged; unit tests pin the admin classifier against the task-store rollup.

### Sequencing

Task-service work (12.1) waits for 2.3 because it edits the same file. 13.1 waits for 2.2 (`bulk` signature). The reapers (13.2) wait for the service methods they will call (11.2, 12.1). 14.1 waits for 9.2 (same adherence area). 15.2 waits for 15.1 and 14.1. Docs (16.2) wait for 10.1 and the refactors.

### Breaking Change Safety

All behavior-preserving or additive. Safe to deploy standalone: yes for every task. 14.2 may change admin output where the two classifiers disagree; the task must enumerate those cases.

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 11.1 | refactor: PR reads and core writes take Principal; move loadScopedPr into the service | API | 6 | 4 | sonnet | — |
| 11.2 | refactor: remaining PR lifecycle methods take Principal | API | 6 | 4 | sonnet | 11.1 |
| 12.1 | refactor: task lifecycle methods take Principal | API | 5 | 4 | sonnet | 2.3 |
| 12.2 | refactor: token and system-cron services take Principal | API | 5 | 3 | sonnet | — |
| 13.1 | refactor: plan service passes the caller's Principal to bulk | API | 3 | 3 | sonnet | 2.2 |
| 13.2 | refactor: reapers go through the service layer | Background | 6 | 4 | sonnet | 11.2, 12.1 |
| 14.1 | refactor: required AccountScope in adherence fetchers | API | 6 | 4 | sonnet | 9.2 |
| 14.2 | refactor: one shared task-state classifier for admin and task-store | API | 5 | 3 | sonnet | — |
| 15.1 | feat: add an adherence-facts read endpoint to task-store | API | 6 | 4 | sonnet | — |
| 15.2 | refactor: admin adherence uses the facts endpoint | API | 5 | 4 | sonnet | 15.1, 14.1 |
| 15.3 | refactor: MCP sessions tool uses /prs?session= and server counts | Shared | 4 | 3 | sonnet | 3.3 |
| 16.1 | refactor: one task-store client factory for agent coding code | Shared | 5 | 3 | sonnet | — |
| 16.2 | docs: extend the layering doc for Pass 3 | CLI | 2 | 1 | haiku | 10.1, 11.2, 12.1, 12.2, 13.1, 13.2, 14.1 |

### Decision Log

- Scope: Dan approved items 1-7 of the gap list; the metrics bulk-fetch and server-side aggregation, plugin and jq cleanups, the `pr_get` composition endpoint and `admin-ui-system-crons` validation are deferred to a possible Pass 4.
- 14.2 is the only task that can change visible behavior; it must list differing cases rather than silently pick one.
- Task ids continue at milestone 11 (Pass 2 ended at 10).

## Pass 4 — 2026-12-21 — no spec (verbal description)

### Context

Passes 1-3 shipped (task-store services take a required `Principal`, metrics providers a required `Scope`, MCP tools slimmed, admin classifier and adherence scope landed). A re-audit of the areas deferred from Pass 3, run against current `main`, found these remaining gaps. The findings come from read-only audits; each task's acceptance criteria require the implementer to confirm its own anchor first.

- One request-path `SYSTEM_PRINCIPAL` remains: `readiness-summary-service.ts` (called from `routes/readiness-summary.ts`).
- `metrics/src/lib/task-store-client.ts` bulk-fetches 1000-row pages and re-filters locally because `/prs` has no window end, `/tasks` and `/prs` have no coalesced-anchor range, and the client cannot send repeated `repo` params the server already accepts.
- MCP: `pr_get` makes about six upstream calls and joins finding outcomes locally; `blocked_overview` pages with hard caps and groups by session locally; `review_findings` filters groups client-side and can report "no findings in the pages examined".
- Plugin scripts and skills page `/tasks` once per status and filter by title prefix or id because `/tasks` has no multi-value `status`, `idPrefix` or `q`; readiness detectors filter `/patrol-findings` by severity and age locally.
- Admin: system-cron validation rules are duplicated between the form and the task-store service; `inScopeRepos` duplicates the scheduler's narrowing; renderers still reduce verification checks to the latest per name, aggregate session hours and layers, hide idea tasks after fetching, and filter agent names over a 500-row in-memory window; work-queue task rows get no repo and so no eligible agents.

**Not in this pass:** server-side aggregates for the metrics service (cycle times, stage durations, counts). That is a large new endpoint family and needs a decision on who owns the anchor rules, so it gets its own pass.

### Design

Same rule as earlier passes: services own business logic and access rules; routes, clients and renderers parse, call and shape. Every server change is additive (new optional params, expansions or fields); every consumer task then deletes its local workaround. mcp-server stays an HTTP client of task-store.

**Tests.** Integration on services for new filters and scoping; smoke for new params and routes; consumer tasks update fake-upstream or recorded-fixture tests and retire the tests of the workarounds they delete.

### Sequencing

Tasks that edit `task-store/src/routes/tasks.ts` and `routes/prs.ts` are chained to avoid conflicts: 18.1, then 20.1, then 21.5 (`/tasks`); 18.1, then 19.3 (`/prs`). The three MCP consumers regenerate `docs/mcp-tools.md` and are chained 19.2, 19.4, 19.6. 21.1 before 21.2 (same page), and 21.6 waits for 21.4 and 21.5.

### Breaking Change Safety

All additive or behavior-preserving. Safe to deploy standalone: yes for every task. Each consumer task depends on its server task so a consumer never calls a parameter that is not deployed.

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 17.1 | refactor: readiness summary passes the caller's Principal | API | 3 | 2 | haiku | — |
| 18.1 | feat: add window end and anchor range to tasks and PRs | API | 6 | 4 | sonnet | — |
| 18.2 | refactor: metrics client uses server filters and repeated repo | API | 6 | 4 | sonnet | 18.1 |
| 19.1 | feat: add group filters to review-findings | API | 4 | 3 | sonnet | — |
| 19.2 | refactor: review_findings tool uses server group filters | Shared | 3 | 3 | sonnet | 19.1 |
| 19.3 | feat: add an expansion to GET /prs/:id | API | 6 | 4 | sonnet | 18.1 |
| 19.4 | refactor: pr_get uses the expansion | Shared | 4 | 3 | sonnet | 19.3, 19.2 |
| 19.5 | feat: add a blocked-by-session summary endpoint | API | 6 | 4 | sonnet | — |
| 19.6 | refactor: blocked_overview uses the summary | Shared | 4 | 3 | sonnet | 19.5, 19.4 |
| 20.1 | feat: multi-value status, idPrefix and q on GET /tasks | API | 6 | 4 | sonnet | 18.1 |
| 20.2 | refactor: learn-dream and the three fix skills use the new params | CLI | 5 | 3 | sonnet | 20.1 |
| 20.3 | feat: add severity and olderThan to patrol-findings | API | 3 | 2 | haiku | — |
| 20.4 | refactor: readiness detectors and scorer use the new filters | CLI | 4 | 3 | sonnet | 20.3 |
| 21.1 | refactor: shared resolveCronScope for scheduler and page | API | 4 | 3 | sonnet | — |
| 21.2 | feat: task-store cron input validation | API | 6 | 4 | sonnet | 21.1 |
| 21.3 | feat: latest check per name and session hours and layers | API | 5 | 3 | sonnet | — |
| 21.4 | refactor: admin renderers use latest checks and rollup totals | API | 4 | 3 | sonnet | 21.3 |
| 21.5 | feat: work-queue repo and eligibility plus agent-name filter | API | 6 | 4 | sonnet | 20.1 |
| 21.6 | refactor: admin drops the 500-row path and post-fetch idea hiding | API | 5 | 4 | sonnet | 21.4, 21.5 |

### Decision Log

- Scope: Dan approved the 11 groups (19 tasks) as drafted; server-side metrics aggregates are deferred to their own pass.
- Cross-area chains exist only to avoid edit conflicts in shared route files and the generated MCP docs.
- Task ids continue at milestone 17 (Pass 3 ended at 16).

## Pass 5 — 2026-12-21 — no spec (verbal description)

### Context

All 54 tasks of Passes 1-4 are deployed. A verification audit of current `main` (read-only subagent reports; the second read only the first part of this plan, so some findings may duplicate earlier passes) found these leftovers. Each task's acceptance criteria require the implementer to confirm its own anchor first.

Security-relevant:
- `TaskService.listReady`, `listBlocked` and `distinct` take raw `agentId`/`repos`/`accountId`; `TaskService.list` takes an optional `principal`, so omitting it skips the admin-only scope check.
- `ReviewPassService` (`record`, `list`, `setGithubReviewId`) takes no `Principal` and relies on the route calling `loadScopedPr` first.
- `ci-result-read-service`, `review-finding-summary-service`, `review-pass-summary-service` and `PullRequestService.claimNext` still take `{repos, accountId}`-style scope values, built inline in their routes.
- `principalFor` (`routes/tasks.ts`) duplicates `principalFromContext`; `sessions.ts`, `system-crons.ts` and `tokens.ts` build principals from the raw `accountId` and so ignore an admin `?accountId=` narrowing the others honor (whether deliberate is unverified).

Consistency:
- The roughly 290-line `GET /tasks` list handler holds ready/blocked/list branching, owner resolution and scope derivation; the session plan route holds a task/session consistency check and account stamping; the verification-checks list handler holds a one-mode rule.
- The layering guards allowlist `routes/tasks.ts` file-wide, do not cover `metrics/` or `admin/`, and the MCP guard only sees inline `.filter(` arrows.
- Clients still work around missing server capability: `pr-census.ts` filters `pr != null` after listing; admin and the merge skill filter by repo or status after fetching; `tasks_list` follows pages itself up to a cap; `session_get` computes `taskCounts` by fetching every task; `blocked_overview` makes one call per repo and re-merges.
- The claim TTL and claim-freshness rule is copied in admin (`claim-ttl.ts`, work-item pages) and the agent (`claim-ttl.ts`, `pr-state-reconciler.ts`).

**Still deferred:** server-side metrics aggregates (needs a decision on who owns the anchor rules) and moving PR-state policy out of the agent reconciler (needs per-pass design).

### Design

Same rule as earlier passes. Task-store services take a required `Principal`; handlers parse, call and shape; clients stop fetching-then-filtering what the server can filter. Server changes are additive; consumer tasks delete the workaround and depend on their server task.

**Tests.** Integration on services for each moved rule and new filter; smoke for params; consumer tests use fake upstreams or recorded fixtures; tasks retire only tests of removed workarounds.

### Sequencing

Edits to `task-service.ts` and `routes/tasks.ts` are chained to avoid conflicts: 22.1, 22.4, 23.1, 24.1, 26.1. 22.2 before 22.3 (both touch `routes/prs.ts`). 22.4 (which removes `principalFor` from `routes/tasks.ts`) is chained in ahead of 23.1; 23.2 after 22.4; 25.1 after 23.2 (sessions). 23.3 (guards) waits for the moves it would otherwise flag.

### Breaking Change Safety

Behavior-preserving or additive. Safe to deploy standalone: yes for every task.

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 22.1 | refactor: ready, blocked and distinct take Principal; list requires it | API | 6 | 4 | sonnet | — |
| 22.2 | refactor: ReviewPassService takes Principal | API | 4 | 3 | sonnet | — |
| 22.3 | refactor: remaining raw-scope services take Principal | API | 6 | 4 | sonnet | 22.2 |
| 22.4 | refactor: one principal builder | API | 4 | 3 | sonnet | 22.1 |
| 23.1 | refactor: move the tasks list orchestration into TaskService | API | 6 | 4 | sonnet | 22.1, 22.4 |
| 23.2 | refactor: move plan and verification-checks rules into services | API | 5 | 3 | sonnet | 22.4 |
| 23.3 | test: tighten and extend the layering guards | Shared | 5 | 3 | sonnet | 23.1, 23.2, 22.3 |
| 24.1 | feat: add hasPr to GET /tasks | API | 3 | 2 | haiku | 23.1 |
| 24.2 | refactor: census, merge skill and admin use hasPr and repo filters | Shared | 6 | 3 | sonnet | 24.1 |
| 25.1 | feat: add taskCounts and PR verdict shape to the session read | API | 5 | 3 | sonnet | 23.2 |
| 25.2 | feat: add repo[] and owner to blocked-summary | API | 5 | 3 | sonnet | — |
| 25.3 | refactor: session_get, blocked_overview and tasks_list use server features | Shared | 6 | 4 | sonnet | 25.1, 25.2 |
| 26.1 | feat: add claimState to task and PR reads | API | 5 | 3 | sonnet | 24.1 |
| 26.2 | refactor: admin and agent drop the claim TTL copies | Shared | 6 | 4 | sonnet | 26.1 |

### Decision Log

- Scope: Dan approved all five groups; the metrics aggregates and the reconciler policy move stay deferred.
- 22.4 must determine whether the admin `?accountId=` difference in three route builders is deliberate before unifying; if it is deliberate it keeps the difference and documents it.
- Task ids continue at milestone 22 (Pass 4 ended at 21).

## Pass 6 — 2026-12-22 — no spec (verbal description)

### Context

All 68 tasks of Passes 1-5 are deployed. A verification audit of current `main` (read-only subagent reports, not confirmed line by line) found little left; Dan then settled seven open questions one at a time:

1. **Verdict anchor:** task-store owns it. Tasks and PRs already have server-side anchor filters (18.1); the quality figures use a third anchor (`mergedAt` for merged PRs, `verdictEvaluatedAt` for closed-without-merge, none without a verdict) defined only in `metrics/src/lib/perfect-pr.ts`. Only a filter moves; aggregates stay in metrics.
2. **Scope:** MCP paging leftovers, account stamping, guards, agent/plugin fetch-then-filter, and the metrics smaller step.
3. **Admin visibility checks:** the member-role detail pages re-implement the list's `scopeAgentIds`/`scopeRepos` rule client-side (`isTaskVisible`, `isPrVisible` in `session-scope.ts`, used in `admin-ui-coding.ts`). Consistency and drift risk, not an active hole; the fix is to let single reads take the same admin-only scope params.
4. **Copies:** one small task removes or shares the real code copies and leaves comments alone.
5. **Reconciler:** a design-only look found nothing worth moving into task-store (about eight of eleven decisions need GitHub data). Two cleanups remain: `claim-invariant-reconciler.ts` looks redundant with the DB CHECK constraint, and `reconcileRecord` nulls PR claim fields the service already clears.
6. **Approach:** the same layering rule as earlier passes applies (see Design below); no new rule was set. 7. **Metrics aggregates stay deferred.** Revisit if dashboard reads get slow or hit the 10,000-iteration page guard, if two services report different numbers for the same figure, or if admin or MCP want cycle times without recomputing them.

### Design

Same rule as earlier passes: services own business logic and access rules; routes, clients and renderers parse, call and shape; clients stop fetch-then-filter. Server changes are additive; consumer tasks delete the workaround and depend on their server task.

**Tests.** Integration on services for each moved rule and new filter; smoke for params; consumer tests use fake upstreams or recorded fixtures and retire the tests of the workarounds they delete.

### Sequencing

27.1, 28.1 and 29.1 are chained (shared task routes and `task-service.ts`). The guard widening (30.1) is last among the code tasks so the tree passes it. The metrics chain (32.x) is independent of the task-store chain.

### Breaking Change Safety

Behavior-preserving or additive. Safe to deploy standalone: yes for every task. 34.1 deletes a reconciler pass only after confirming the DB constraint exists on every deployment.

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 27.1 | feat: repo[] on block-episodes summary and a server limit on task events | API | 5 | 3 | sonnet | — |
| 27.2 | refactor: task_get and blocked_overview use the server features | Shared | 5 | 3 | sonnet | 27.1 |
| 28.1 | refactor: create and bulk account stamping into TaskService | API | 5 | 4 | sonnet | 27.1 |
| 28.2 | refactor: plan account stamping into SessionPlanService | API | 3 | 3 | sonnet | 28.1 |
| 29.1 | feat: scoped single task and PR reads | API | 5 | 3 | sonnet | 28.1 |
| 29.2 | refactor: admin detail pages use the server scope | API | 4 | 3 | sonnet | 29.1 |
| 30.1 | test: widen the layering guards | Shared | 5 | 3 | sonnet | 27.2, 28.2, 29.2, 31.1, 32.3, 33.1, 34.1 |
| 31.1 | refactor: agent checks and plugin docs stop fetch-then-filter | Shared | 5 | 3 | sonnet | — |
| 32.1 | feat: verdict-anchor range filter on /prs | API | 6 | 4 | sonnet | — |
| 32.2 | feat: coverage repo filter and windowed cron-task and sibling reads | API | 5 | 3 | sonnet | — |
| 32.3 | refactor: metrics client uses the new server filters | API | 6 | 4 | sonnet | 32.1, 32.2 |
| 33.1 | refactor: share or remove the real admin and agent code copies | Shared | 5 | 3 | sonnet | 29.2 |
| 34.1 | refactor: remove the redundant claim-invariant reconciler and PR claim nulling | Background | 4 | 3 | sonnet | — |
| 35.1 | docs: layering updates, verdict-anchor ownership and aggregate triggers | CLI | 2 | 1 | haiku | 30.1, 32.3 |

### Decision Log

- Dan decided: task-store owns the verdict anchor (filter only); item 3 (admin visibility) is included; the copies task is included, comments untouched; the reconciler cleanup task is included; metrics aggregates stay deferred with the triggers above.
- 34.1 must check the claim read-then-PATCH race in `reconcileRecord` and record the answer in the PR.
- Task ids continue at milestone 27 (Pass 5 ended at 26).

## Pass 7 — 2026-12-22 — no spec (verbal description)

### Context

All 82 tasks of Passes 1-6 are deployed or merged. A final verification audit of `origin/main` plus a metrics duplication check (read-only subagent reports, not confirmed line by line) found Pass 6 mostly delivered with these leftovers:

- The task-store layering guard's `ACCOUNT_ID_ALLOWLIST` still carries 26 entries (6 in `routes/tasks.ts`, covered by 36.3), mostly `resolveWriteAccountId` in the readiness-snapshots, coverage-snapshots, cron-runs, patrol-findings, documents, PR and system-cron routes, plus the sessions list scope pass-through (`routes/sessions.ts`). Same fix as 28.1, applied to those routes.
- The six `routes/tasks.ts` allowlist entries are the dead `stampAccountId` (`routes/tasks.ts:440`), the two `delete` lines (1318, 1343), the create-conflict check on `c.get("accountId")` (460) and the two `c.req.query("accountId")` pass-throughs (1321, 1350). The conflict check and pass-throughs move into `TaskService` via the Principal, like 28.1.
- 31.1 missed `agent/src/coding/pr-cron-labels.ts`, which pages `/tasks?repo=` and filters `pr != null` though `hasPr` exists.
- 21.6 did not fully land: `admin-ui-sessions-list.ts` still fetches 500 sessions and filters by agent in memory, capping `total` at 500; `/sessions` needs an agent-name filter.
- Two admin `isAdmin` checks duplicate existing policy helpers (`scopeCanConfigureAgent`, `resolveRoleViewScope`); one `CodingPrincipal` sentence in `docs/architecture.md` is stale.
- Metrics: the local verdict re-filter in `metrics/src/lib/perfect-pr.ts` is redundant now that task-store owns the filter, no test runs the SQL anchor and `qualityPrAnchor` on the same rows, `DASHBOARD_TZ` is declared twice, and the LA-midnight-to-UTC helper exists three times (the metrics and MCP copies try the PST/PDT offsets in opposite order; whether they ever disagree is untested).

Metrics server-side aggregates stay deferred (no figure is computed two ways or twice).

### Design

Same rule as earlier passes. Services own account resolution and scope; routes parse and call. Consumers use server filters. Everything is behavior-preserving or additive.

**Tests.** Integration on services for each moved rule; smoke tests unchanged; new parity tests for the anchor and the reporting-day helper.

### Sequencing

36.1, 36.2 and 36.3 are chained (shared routes and the guard allowlist file). 37.2 follows 36.2 (sessions route); 37.3 follows 37.2 (shared admin files).

### Breaking Change Safety

Behavior-preserving or additive. Safe to deploy standalone: yes for every task.

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 36.1 | refactor: write-account resolution into the snapshot, run, finding and document services | API | 6 | 4 | sonnet | — |
| 36.2 | refactor: write-account and scope resolution into the PR, system-cron and session services | API | 6 | 4 | sonnet | 36.1 |
| 36.3 | refactor: remove the dead account stamper, leftover deletes and remaining tasks.ts account handling | API | 4 | 3 | sonnet | 36.2 |
| 37.1 | refactor: pr-cron-labels uses hasPr | Shared | 2 | 2 | haiku | — |
| 37.2 | feat: agent-name filter on /sessions and drop the 500-row admin path | API | 5 | 4 | sonnet | 36.2 |
| 37.3 | refactor: replace admin isAdmin duplicates and fix the stale docs sentence | API | 3 | 2 | haiku | 37.2 |
| 38.1 | refactor: delete the local verdict re-filter, add anchor and reporting-day parity tests | API | 5 | 3 | sonnet | — |

### Decision Log

- Dan approved all seven items as drafted after the final audit; metrics aggregates remain deferred with the triggers recorded in Pass 6.
- 38.1: the reporting-day helpers are made one only if the parity test shows a mismatch; otherwise the test stays as the guard.
- Task ids continue at milestone 36 (Pass 6 ended at 35).

## Pass 8 — 2026-12-23 — no spec (verbal description)

### Context

All 89 tasks of Passes 1-7 are deployed. A check of the remaining layering-guard allowlists found five `ACCOUNT_ID_ALLOWLIST` entries left, all in `routes/tasks.ts` on the create and bulk paths. PR #6817 (36.3) left them because `TaskService` does not yet cover them and removing them would change behavior: the route picks the create-conflict error from `c.get("accountId")`, strips a client-supplied `accountId` before calling the service (single create and bulk), and passes the raw `?accountId=` to the service at two call sites. 28.1 delivered most of the stamping move but not these.

### Design

One task. `TaskService.create` and `bulk` ignore a client-supplied `accountId` themselves (the account comes from the `Principal` and the explicit admin override), the service raises the right create-conflict error for the Principal, and the route stops branching on the account. The raw `?accountId=` pass-through becomes an explicitly named `accountOverride` argument and stays as two reviewed, commented allowlist entries (edge parsing of an admin override). Behavior-preserving for HTTP callers; direct service callers that supply `accountId` for unscoped principals must be found and updated.

### Sequencing / Breaking Change Safety

Single task, no dependencies. Safe to deploy standalone: yes, provided direct service callers are updated in the same PR.

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 39.1 | refactor: finish moving create and bulk account handling into TaskService | API | 5 | 3 | sonnet | — |

### Decision Log

- Dan chose to queue this as a final one-task pass rather than accept the five entries as documented exceptions.
- Task id continues at milestone 39 (Pass 7 ended at 38).
