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
