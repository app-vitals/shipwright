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
