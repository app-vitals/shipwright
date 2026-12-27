# Task Store

The Shipwright task store is the backing database for the plan-execute-review loop — it holds all tasks, their statuses, dependencies, and PR tracking records.

The HTTP service (artifact **D**) is the **only** backend — a Postgres-backed Hono service reached via `SHIPWRIGHT_TASK_STORE_URL` + `SHIPWRIGHT_TASK_STORE_TOKEN`. The plugin has no local file or Jira fallback and no bundled CLI script; every command and skill (`dev-task`, `review`, `patch`, `plan-session`, the `task-store` skill) talks to the HTTP API directly via `curl`. See [configuration.md](configuration.md) for env vars. For a local store, run `~/shipwright/scripts/local-store.sh` (or `task store:local`) — it boots Postgres + the task-store image, mints an unscoped token, and writes it to a file you source (`~/.shipwright/local-store.env` by default); see [quickstart.md](quickstart.md).

**Full endpoint reference** — every route, parameter, request/response shape, and status code, including behavioral nuance like atomic claim semantics and lifecycle-guard restrictions — lives in the generated [`task-store/openapi.json`](../task-store/openapi.json) spec (human-browsable summary: [`docs/mcp-tools.md`](./mcp-tools.md)). **Practical usage** — curl-based examples for auth setup, common queries, and claim/release/patch calls — lives in [`plugins/shipwright/skills/task-store/SKILL.md`](../plugins/shipwright/skills/task-store/SKILL.md).

This page covers only the cross-cutting behavioral rules that don't belong to any single endpoint.

---

## HTTP service

### Authentication

Two `Bearer`-authenticated token types: **Admin** (`agentId: null`) — unrestricted, all endpoints and agents; **Agent** (`agentId` set) — scoped to its own tasks and repos. Tokens are minted via `POST /tokens` (admin only); the raw value is returned once and only its SHA-256 hash is stored. Either type can also be minted read-only (`readOnly: true`), which limits it to `GET`/`HEAD`/`OPTIONS` (see [Token management](#token-management)).

Agent tokens are repo-scoped via a remote scope resolver. If the resolver call fails (network error, timeout, non-2xx, malformed JSON), the agent's `repos` array is forced to `[]` as a fail-safe, and the response's `scopeDegraded` flag is set to `true` so callers can distinguish "resolver outage" from "this agent genuinely has zero repos."

Every authenticated request also resolves a shared `Caller` identity (`@app-vitals/agent-lib/request-context`, common to admin/task-store/metrics) onto the context as `caller`: admin tokens → `{name: "admin", scope: "*"}`, agent tokens → `{name: agentId, scope: agentId}`. `callerLabel()` renders it as `name (scope)` (or `anonymous` when unresolved) and the unhandled-error log line embeds it for observability — e.g. `[task-store] unhandled error (caller: agent-42 (agent-42)): ...`.

### Account scope (tasks)

Every task row carries a required `accountId` (never `NULL`, and no database default: every insert must name its account, so a write without one fails at the database). Single-tenant installs conventionally use the `default` account via `SHIPWRIGHT_TASK_STORE_ACCOUNT_ID`. The auth middleware resolves the caller's account alongside its repos, and `task-store/src/account-scope.ts`'s `resolveAccountScope()` turns it into a filter:

- **Agent tokens** see and mutate only their own account's tasks. An agent with no account has no access (account-consistency-7.1): an unassigned agent (the resolver returns `accountId: null`), or an agent token on a store with no scope resolver and no `SHIPWRIGHT_TASK_STORE_ACCOUNT_ID`, gets the same no-access sentinel as an agent whose scope lookup failed — it matches no rows and cannot create tasks (403). It never falls back to `default`. On a standalone store (no scope resolver) with `SHIPWRIGHT_TASK_STORE_ACCOUNT_ID` set, agent tokens get that account. The PR claim-next and census routes (`POST /prs/claim-next`, `POST /prs/census`, `GET /prs/census/cursor`) refuse that sentinel up front with a 403 (`account scope unavailable`) rather than running unscoped. Scope filters test for "is a string", never truthiness, so the empty sentinel still filters (`isAccountScoped()` in `task-store/src/account-scope.ts`). A client-supplied `?accountId=` is ignored. Repo/assignee scoping still applies on top. Single-record operations (`GET`, `PATCH` and `DELETE /tasks/:id`, and the claim, heartbeat, complete, fail and release routes) run that ownership check inside `TaskService`, which takes the caller as a `Principal`: `assertCanAccessTask` in `task-store/src/access-policy.ts` returns `404` for a task outside the account and `403` (`task belongs to a different agent`) for a task the agent is neither assigned nor claimed on, in a repo outside its scope. Admin principals skip the ownership check.
- **Admin tokens** see every account unless `?accountId=` narrows them to one.
- **Reads** — `GET /tasks` (incl. `?ready=true` / `?state=ready` / `?state=blocked`), `GET /tasks/distinct`, `GET /tasks/:id`, and every `/tasks/:id/*` route — filter by the caller's account. Another account's task is a `404`, never a `403`, so its existence isn't revealed. `GET /tasks/:id` also takes the admin-only `scopeAgentIds` and `scopeRepos` the list takes; a task outside them is the same `404`, and an agent token sending them gets a `400`.
- **Dependencies never cross accounts.** Ready/blocked resolution loads only the caller's account graph, and an unrestricted admin load is resolved one account at a time, so a dependency id that exists only in another account is always unresolved — and another account's in-progress tasks never trip the [same-branch exclusivity guard](./task-store-pr-tracking.md#same-branch-exclusivity-guard).
- **Writes** — `POST /tasks` and `POST /tasks/bulk` stamp `accountId` from the caller (agent → its account; admin → see below), ignoring any body value. Only admin tokens may change a task's `accountId` via `PATCH`.

#### Service key scope

The task store calls the admin service with `SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY` for exactly three routes (grepped from `task-store/src`): `GET /agents/{id}` (the scope resolver that maps agent tokens to repos and account), `GET /principals/by-email` (owner email resolution, `task-store/src/owner-sync.ts`) and `POST /account-lookup/by-repos` (account choice, `task-store/src/account-lookup.ts`). A `platform.read` key is sufficient from platform release 1.207.0; no `*` key is needed. The `*` key still works, so this is not a breaking change. Platform handler gates: `GET /agents/{id}` passes platform callers (`isAdminOrSessionMember` includes `isPlatformCaller`); `GET /principals/by-email` and `POST /account-lookup/by-repos` call `requireAdminOrPlatformReader`, and the POST is on `PLATFORM_READ_POST_ROUTES` so the middleware lets `platform.read` through. Without the scope resolver, agent tokens resolve to no repos.

#### Choosing the account for admin-created work

Admin-token creates of tasks (`POST /tasks`, `POST /tasks/bulk`), plans (`POST /sessions/:slug/plan`) and planning documents (`POST /documents`) pick their account in this order (`task-store/src/account-lookup.ts`):

1. `?accountId=` when given.
2. Otherwise the admin account lookup by repo (`POST /account-lookup/by-repos` on the admin service, reached with `SHIPWRIGHT_TASK_STORE_AGENTS_URL` and `SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY`): a single-account deployment uses its only account; otherwise every repo involved (task repos; a plan's home, target and task repos; a document's home and target repos) must resolve to the same one account.
3. Otherwise the call is refused and nothing is written: `422 {error, reason, accountIds, repos}` when repos span accounts, a repo is in several or no accounts, or there is no repo; `503` with `reason: "lookup_failed"` when the lookup fails. A failed lookup never falls back to `default`. Retry with `?accountId=` chosen from `accountIds`.

Callers that hold an admin token should name the account instead of relying on the lookup. There is no `default` fallback (account-consistency-7.1): an admin-token write with no resolvable account fails with `422` and `reason: "account_required"`, the error naming `accountId`. That covers task, plan and document creates with no lookup configured, and every write that takes its account only from the caller: PR claim and census (`POST /prs/claim`, `POST /prs/census`, `GET /prs/census/cursor`), `POST /system-crons` and every single-cron system-cron route (`PATCH /system-crons/:id`, `/enable`, `/disable`, `/fire`, `GET /system-crons/:id/last-trigger` and `/triggers`, see [System crons](#system-crons)), `POST /patrol-findings/batch`, `POST /cron-runs`, `POST /coverage-snapshots` and `POST /readiness-snapshots` (the last four also accept `accountId` in the body). By-id writes (`PATCH /prs/:id`, `PATCH /tasks/:id`, and so on) address an existing row and need no account.

| Caller | How it names the account |
|---|---|
| Metrics service (read-only) | `METRICS_TASK_STORE_ACCOUNT_ID` (chart: `metrics.provider.taskStoreAccountId`); unset reads every account on purpose |
| Token provisioning client (`POST`/`GET`/`DELETE /tokens`) | none needed: the token routes are not account-scoped, and a token takes its account from the agent it is scoped to |
| Preview canary | `PREVIEW_ACCOUNT_ID` (written by `task preview:up --env-out`), sent as `?accountId=` on its task writes |
| Real-services e2e harness | reads pass `?accountId=` for the seeded account; the hijack checks read all accounts on purpose |
| `quickstart-clean-box` workflow | `SHIPWRIGHT_ACCOUNT_ID` (`default`) as `?accountId=` |
| `bump-agent` workflow (read-only) | optional repo variable `TASK_STORE_ACCOUNT_ID`; unset looks in every account on purpose |
| Plugin scripts (cron-run-recorder, agent-readiness-scorer, coverage-summary) | `SHIPWRIGHT_ACCOUNT_ID` (admin tokens only; agent tokens ignore it) |

Agent tokens always write to their own account and never call the lookup. System crons are per account: each cron route acts on one account, and system-cron tasks carry the account the cron fired in. Without the admin URL and key configured (a standalone store), admin creates use the account named by `SHIPWRIGHT_TASK_STORE_ACCOUNT_ID` (trimmed; blank counts as unset) in place of the lookup, and `?accountId=` still wins. On a standalone store, agent tokens also get that account. When it is unset too, startup logs a warning: admin-token writes without `?accountId=` are a `422` and agent tokens have no access. The local image and `task store:local` set it to `default`.

The single-session routes (`GET`/`PATCH /sessions/:slug`, the planning lock) let an admin omit `?accountId=` when exactly one account holds that slug; several accounts is a `422` listing them (`reason: "session_in_several_accounts"`), and a slug no account holds is a `404`. Without a slug lookup configured, an admin must pass `?accountId=` (`422`, `reason: "account_required"`).

**Phase 1 limitation — task ids are global.** `Task.id` is still a single global primary key, so two accounts cannot both use the same id (e.g. `SSP-1.1`). Uniqueness is also case-insensitive: `SSP-1.1` and `ssp-1.1` are the same id, enforced by a `lower("id")` unique index added in migration `20261128010000_add_case_insensitive_unique_indexes` (which does the same for `Session.slug` per account). When an agent token's create or bulk insert collides, the response is always `409 {"error": "task id unavailable"}` — the same body whether the id is taken in the caller's own account or in another one, so the collision never reveals another tenant's ids. Pick a different id (e.g. a different session prefix) and retry; bulk inserts remain all-or-nothing. Admin tokens still get the detailed `task '<id>' already exists` message.

To move a repo's task data to another account (sessions, tasks, PRs, documents, checks, snapshots, cron runs and findings), use the `move-task-data` admin tool in the task-store image; see [task-data-move.md](task-data-move.md).

### Error handling

A single `app.onError` hook (`task-store/src/app.ts`) dispatches every thrown error across **three** tiers:

1. **`ApiError` subclasses** (`task-store/src/errors.ts`) — answered with their own status, no Sentry capture: `BadRequestError` → 400, `UnauthorizedError` → 401, `ForbiddenError` → 403, `NotFoundError` → 404, `ConflictError` → 409 (e.g. a lost claim race), `PayloadTooLargeError` → 413, `WebhookDeliveryError` → 502.
2. **Bare `HTTPException` with `status < 500`** — treated exactly like an `ApiError` (own status, **no** Sentry capture). This covers errors `hono`/`@hono/zod-openapi` raise before any handler runs, notably a malformed JSON request body rejected by hono's own `c.req.json()` parse path — a routine 4xx, not a reported 500.
3. **Everything else** (including an `HTTPException` with `status >= 500`) — an unhandled error: captured by Sentry if configured, logged via `console.error` with the resolved caller label (see [Authentication](#authentication)), and answered with a generic 500 (or the `HTTPException`'s own `>= 500` status).

### Outbound webhook

The task store can notify a downstream service of task writes via a generic `{ type, data }` webhook — configured entirely through env vars (`SHIPWRIGHT_TASK_STORE_WEBHOOK_URL`/`_TOKEN`/`_SIGNING_SECRET`/`_TIMEOUT_MS`, see [`docs/configuration-agent.md`](./configuration-agent.md#metrics--admin--chat--task-store-services)). `task.write` is the only event type today, firing from every `TaskService` method that creates or mutates a task row (`create`, `bulk`, `markMergedByPr`, `update`, `claim`, `complete`, `fail`, `release`, `unblock`, `recordSkip`, `resetSkip`) — `remove()` and `heartbeat()` deliberately don't fire it. Delivery is **fail-closed with no retry**: the dispatch happens inside the same transaction as the write it announces, so a delivery failure rolls back the entire write rather than leaving an unannounced task row. See `task-store/src/webhook-dispatcher.ts` for the envelope/signature implementation.

### Sessions

A `Session` row is upserted automatically whenever a task write sets a non-blank `session` field — on `POST /tasks`, `POST /tasks/bulk` and `PATCH /tasks/:id`. `/shipwright:plan-session` sets an explicit session. Cron-origin tasks (`originKind: "cron"`) created through `POST /tasks` or `POST /tasks/bulk` without a session get one derived as `{originRef}-{repo-slug}` (e.g. `error-patrol-shipwright` for `originRef` `error-patrol` and repo `org/shipwright`), and the Session row is upserted for it in the same write. The derivation needs a non-blank `originRef` and `repo`; if the derived slug is not a valid session slug, the task is created without a session and a warning is logged. Externally-opened PRs and tasks from other origins carry no session unless they set one. See `GET /sessions` / `GET /sessions/:slug` in the OpenAPI spec for the rollup shape and query params, and [`docs/agent-web-ui.md`](./agent-web-ui.md) for the admin UI's Sessions tab.

### Planning documents

A `PlanDocument` row (PLU-2.1 schema) records one numbered spec, or the session's single plan, living as a file in the session's home repo. The document service (`task-store/src/document-service.ts`) and routes (`task-store/src/routes/documents.ts`) expose three endpoints:

- `POST /documents` registers a document. It is idempotent on the unique key `(accountId, session, kind, number)` (plans are always number 1): registering the same key again updates `repo`, `path`, `prUrl`, `repos` and `originTaskId` on the one row, and fields omitted from the later request are left as they were. Registering also ensures the `Session` row exists (until now sessions were only created as a side effect of task writes), sets the session's `owner` from the first document that carries one (a later document never overwrites it; the document itself stores no owner) and sets `homeRepo` when it is empty. Older plugins may still send `state`, `plannedAt`, `commitSha` or `title`: those fields are accepted and ignored. The optional stamp `pluginVersion`, `model` and `ranBy` (`person` | `agent_with_person` | `agent_autonomous`) records the run that wrote the document; the first stamp wins, so registering an already-stamped document again never changes it (an unstamped one takes the first stamp that arrives), and a request that omits all three succeeds and stores `null`. An unknown `ranBy` is a `400`. On a spec, an optional `originTaskId` closes out the task it answers: an open `initiative`, `idea` or `prd` task becomes `done` with `source` set to the spec path, `completedAt` stamped and `specDocumentId` linked, in the same transaction; an already-closed one (`done`, `merged`, `deployed`, `released`, `cancelled`) is only linked; a `dev` task, a missing task or (for agent tokens) a task in a repo outside the token's scope is left alone, never an error. The document's home `repo` must be in the caller's repo scope: an agent token registering outside its scope gets `403`; admin tokens are unrestricted.
- `GET /documents` filters on `session`, `kind` and `planned` (admin tokens may also narrow with `accountId`); `?owner=` was removed and is now a `400` like any unknown parameter. `planned` is derived from tasks: `planned=false` returns specs that no task references (via `Task.specDocumentId`) and whose PR is not `closed`; `planned=true` returns specs that a task references. Each returned document carries two derived fields: `prState` (`open` | `merged` | `closed`, or `null` when the document has no parseable `prUrl` or no PR record) and `planned` (specs only; `null` for plans). Neither is stored. Unknown query parameters are a `400` via `rejectUnknownQuery()`, like `GET /tasks` and `GET /sessions`. Agent tokens only see documents in their own account whose home repo is in their repo scope.
- `PATCH /documents/:id` sets `prUrl`. `owner`, `ownerId`, `ownerType`, `state`, `plannedAt`, `commitSha` and `title` from older plugins are accepted and ignored. A document outside the caller's account or repo scope is `404`.

Sessions carry the planning fields too (PLU-2.3). `GET /sessions` and `GET /sessions/:slug` return `ownerId`/`ownerType` (and a deprecated always-`null` `owner`), `homeRepo`, the session's `documents` and `repos`, which is derived from the session's tasks (document repos are reported on each document, and count toward an agent token's write scope). Each returned document carries the same derived `prState` and `planned` fields as `GET /documents`; the `repo` and `org` filters apply to those repos, and `GET /sessions` gains `owner` (email, resolved to a principal) and `ownerId` filters. `GET /sessions?agentId=<id>` is repeatable and accepts comma-separated values (any-of): a session matches when its rollup `agentIds` holds at least one of them. It narrows before `total` and cursor paging, so both describe the filtered set; a single value behaves as before, and the admin Sessions page resolves its agent-name filter to ids and sends them this way. `PATCH /sessions/:slug` accepts `owner`, `homeRepo` (both nullable). A stale `repos` key in the body is ignored (not a 400): sessions no longer store declared repos. `GET /sessions/:slug` (the single read, not the list) additionally returns `taskCounts` (task count per status; `counts` only splits open/closed) and `prs` (the PRs linked to the session's tasks, each with `perfectPr`, `strictPerfect` and `missedParts`, set only for merged PRs and otherwise `null`, `null` and `[]`). Both are additive.

`PATCH /sessions/:slug` (owner, homeRepo) follows task-store scope (PWE-1.1) rather than being admin-only. Admin tokens are unrestricted (`?accountId=` addresses one account). An agent token may write when every repo in the session (task repos and document home/target repos) is in its scope. A session the agent cannot see, or one in another account, is `404` (no existence leak); a visible session only partly in scope is `403`; a session with no repos is admin-only (`403` for agents). Sending `title` or `archived` is a `400` (no longer supported on this route); a session's title and archive state are not changed through PATCH. Archiving happens only via the `SessionRetentionReaper` sweep (see [`task-store-pr-tracking.md`](./task-store-pr-tracking.md#session-archive-sweep)). The planning-lock routes are unchanged.

`POST /sessions/:slug/plan` (PWE-3.1) does in one transaction what a planning pass used to do in three calls. Body: `{ plan: { repo, path, owner?, repos?, pluginVersion?, model?, ranBy? }, tasks: [...], specs?: number[], holder?, closes?: { taskId } }` (a `plan.title` from older plugins is ignored; the plan's stamp follows the same first-write-wins rule as `POST /documents`). It ensures the session row (setting `owner` and `homeRepo` as `POST /documents` does), registers the plan document (number 1, idempotent), checks the listed specs (planned-ness is derived from the task references, nothing is stamped on the spec), and creates the tasks with the same validation as `POST /tasks/bulk`, stamped with the session, `planDocumentId`, `originKind: document` and `originRef` (both the plan document id). It returns `{ planDocumentId, inserted }`. The write also does the session bookkeeping an agent used to do by hand: (1) task-level `owner` fields are accepted and ignored (a task's owner is its session's); (2) when the request carries an explicit `holder`, the planning lock is released on success (a no-op when free or expired) and stays held when the write fails; (3) `closes: { taskId }` closes an open `initiative`, `idea` or `prd` task (`done`, `source` = the plan path, `completedAt`, `planDocumentId` linked) or, if it is already closed, only links `planDocumentId`; a missing task, a `dev` task or a task outside an agent token's repo scope is left alone and is not an error; (4) every number in `specs` must be referenced by a task, through `specDocumentId` (the spec's id) or `specNumber` (the spec's number, resolved to `specDocumentId` and not stored), otherwise the call is a `400` and nothing is written. When `specs` lists exactly one number, a task that names neither `specNumber` nor `specDocumentId` defaults its `specDocumentId` to that spec; with several listed specs, each task must name its spec explicitly. Closing does not fire a `task.write` webhook. Agent tokens need every repo in scope: the plan's `repo` and `repos`, every task `repo`, and every repo the session already spans (`403` otherwise). A planning lock held by anyone other than `holder` (default: the token's agent id, or `admin`) is a `409` with the lock body. A task id collision (`409`), an unregistered or unreferenced spec (`400`) or a webhook delivery failure (`502`) rolls back everything, including the session row and the plan document. `/shipwright:plan-session` makes this single call (Step 6b) after one `GET /sessions/:slug` and one lock acquire, passing the acquired `holder` and `closes`, with no separate document registration, spec PATCH, session `repos` PATCH, lock release or initiative close-out; it then runs `plugins/shipwright/scripts/open-docs-pr.ts`, which opens the docs PR and PATCHes `prUrl` on each document it is given. `/shipwright:prd` likewise needs one `GET /sessions/:slug`, one `POST /documents` (with `originTaskId` to close the initiative) and the same script. `POST /tasks/bulk` is unchanged and remains what the other fix skills use.

Scoped-token reads widen additively: besides the existing task-based rule, an agent token sees a document, and its session, when the document's home repo or any of its target repos is in the token's scope, so a spec registered before any task exists is readable. A session's `documents` list is filtered to the documents the token can see. Writes keep their rules (`POST /documents` needs the home repo in scope; `PATCH /documents/:id` is still home-repo only).

Planning lock and scope preflight (PLU-2.4). `POST /sessions/:slug/lock` takes a self-expiring (15 minute) planning lock before a pass reads the plan; `DELETE /sessions/:slug/lock` releases it explicitly (the plan command no longer calls it: the plan POST releases the lock when it carries `holder`). The holder is the optional body `holder`, else the token's agent id (`admin` for admin tokens). Acquiring a held, unexpired lock returns `409` with `error`, `holder`, `acquiredAt` and `expiresAt`; an expired lock can be re-acquired, and the holder re-acquiring extends it. Releasing a live lock as a non-holder returns `403`; releasing a free or expired lock is a no-op. `GET /sessions/preflight/scope?repo=a&repo=b` is a read-only credential check (not a permission model; the plan command no longer calls it, the plan POST's own scope check answers `403`): it returns `{ covered, uncovered }` for the calling token, where admin tokens cover everything and an agent token covers the repos in its resolved scope.

The MCP server's task-store tools are read-only and come from the hand-written registry (see [`docs/mcp-tools.md`](./mcp-tools.md)); write routes such as `documents_create` and `documents_update` are not exposed.

### Task `pr` field

`Task.pr` is an integer column. `POST /tasks`, `POST /tasks/bulk` and `PATCH /tasks/:id` normalize a supplied `pr` (`normalizePr` in `task-store/src/validate.ts`) to a positive integer: a positive integer, an integer string, or a `https://github.com/<owner>/<repo>/pull/<n>` URL are all accepted (`null` clears it). Anything else, or a value above the INT4 maximum, is a `400` naming the accepted forms rather than a Prisma `500`.

`Task.causedByPr` is a different field: a nullable `org/repo#number` naming the PR a defect came from, whereas `pr` is the PR the task itself produces. It is set by whoever files the task (never inferred), validated on `POST /tasks`, `POST /tasks/bulk` and `PATCH /tasks/:id` (malformed is a `400`, nothing written), and first write wins. See [Linked defects](./task-store-quality-recording.md#linked-defects).

### PATCH request field validation

`PATCH /tasks/:id` rejects any body key that is not a valid Task column with a `400` error, naming the unknown field(s). This prevents typos (e.g., `notes` instead of `note`) and malformed requests from reaching Prisma's validation layer, which would otherwise surface as a `500` error. The set of valid fields (`TASK_PATCH_FIELDS` in `task-store/src/routes/tasks.ts`) is kept in sync with `Prisma.TaskScalarFieldEnum` via a unit test — mismatch is a build-time failure, not a deployment surprise.

`POST /tasks`, `POST /tasks/bulk` and `PATCH /tasks/:id` also type-check the non-string columns that the passthrough body schemas leave untyped (`assertTaskFieldTypes` in `task-store/src/routes/tasks.ts`): integer fields such as `complexity`, `skipCount` and the token counters must be an integer or `null`; `hours`, `coverageDelta` and `costUsd` a finite number or `null`; `hitl` a boolean or `null`; `acceptanceCriteria` and `dependencies` an array of strings. A mistyped value (e.g. `complexity: "S"`) is a `400` naming the field — there is no string-to-number coercion — rather than a Prisma `500`.

#### Dev-task reporting fields (`specComplianceResult`, `ciGateResult`, `docsSkipReason`)

These three optional fields ride the dev-task hand-off `PATCH`. `specComplianceResult` is an array of `{ criterion: string, result }` with `result` one of `met`, `partial`, `not_met`; `ciGateResult` and `docsSkipReason` are strings (or `null`, which clears).

- On `PATCH /tasks/:id` a malformed value in any of the three never fails the request. The field is ignored (the stored value is kept, nothing is guessed), every other field is applied, and the `200` response carries `ignoredFields`: a list of `{ field, reason }`. The key is absent when nothing was ignored. This is so a reporting slip cannot refuse the status and PR number in the same hand-off.
- Inside a valid `specComplianceResult` array the reviewer's own spellings of `result` (`MET`, `Partial`, `NOT MET`, any case) are stored as `met`, `partial`, `not_met`. An array with an unknown `result`, or an entry without a string `criterion`, is ignored as a whole; a bare string such as `"MET"` is ignored too.
- `POST /tasks` and `POST /tasks/bulk` stay strict: a malformed value is a `400`. Every other field on `PATCH` is validated as before and still returns `400`, changing nothing.
- Implemented by `normalizeHandoffFields` in `task-store/src/validate.ts`, called from the `PATCH /tasks/:id` handler before `assertTaskFieldTypes`.

#### Run stamp (`pluginVersion`, `stampModel`)

The run stamp records which plugin version and model ran a unit of work. It is nullable and default-free: `Task.pluginVersion` and `Task.stampModel` are written by the dev-task hand-off `PATCH`, and `PullRequest.patchPluginVersion` and `PullRequest.patchStampModel` by the first stamped patch cycle (`POST /prs/:id/patch`). First write wins: once a column holds a value, later writes are ignored, so the stamp always names the run that first handed the work off. `stampModel` is the run's own model; `Task.model` remains the tier the task was planned for. On `PATCH /tasks/:id` a malformed stamp value is ignored and named in `ignoredFields`, the same as the other reporting fields. Rows written by older plugins keep `null`. The review-pass stamp is documented under [Review passes](./task-store-quality-recording.md#review-passes).

### GET list query parameter validation

`GET /tasks`, `GET /sessions` and `GET /documents` reject any query parameter the endpoint does not document with a `400` error, naming every unknown parameter and listing the accepted ones. This prevents typos (e.g., `?sesion=x` for `?session=x`) and stray parameters from silently widening results to the whole store. The accepted parameter set is derived from the same zod schema that generates the OpenAPI spec (`TaskListQuerySchema`, `SessionListQuerySchema`, `PlanDocumentListQuerySchema`), so the documented and validated sets cannot drift. The check is shared via the `rejectUnknownQuery()` helper in `task-store/src/lib/reject-unknown-query.ts`.

Error body example: `{"error":"unknown query parameter: sesion (accepted: status, state, source, session, ...)"}`

A documented parameter with a bad value still returns `400` from schema validation — this validation gate catches *unknown* parameters only, before schema coercion.

### Task status lifecycle

```
pending → in_progress → pr_open → approved → merged → deployed
                                                    ↘ released
                                                    ↘ done
```

Terminal statuses (closed): `merged`, `done`, `deployed`, `released`, `cancelled`.
`released` (with its `releasedAt` stamp) mirrors `deployed`/`deployedAt` for changes that ship on a
release cadence rather than a direct deploy.
Paused status: `blocked` (returned to `pending` on retry).

Shipwright's own pipeline ends at `merged`, which is a closed status. `released` and `deployed` are optional and are recorded by each repo's own release tooling via `PATCH /tasks/by-pr` (see [Marking merged tasks deployed or released by PR](#marking-merged-tasks-deployed-or-released-by-pr)). A task that stays at `merged` is not stuck, but if nothing records the release or deploy, an `ID@released` or `ID@deployed` dependency on it is never satisfied (see [Per-edge status gates](#per-edge-status-gates)).

**Single blocking mechanism.** A task or PR has exactly one way to be stopped from dispatch: a task is `status: blocked` and a PR is `blocked=true`, each with a `blockedReason`, cleared via `/unblock`. No feature may add a parallel hold or pause state. `hitl` is a separate concept (work that needs a human to execute it), not a second blocking mechanism. The required-dispatch gate is the worked example: a gate miss blocks through `blocked` with a `gate:` reason.

**Which flag, which record.** `hitl` is intentional, human-executed work and exists only on a task. `blocked` means the automation cannot move forward; it goes on a task or a PR, whichever work item the command or skill is operating on: patch, merge and review block the PR; dev-task, plan-session and dev-command block the task.

**Create-as-blocked.** `POST /tasks` and `POST /tasks/bulk` accept `status: blocked` with a `blockedReason`, so a task can land blocked in a single call and is never briefly ready (it is absent from `?ready=true`). The server stamps `blockedAt` on create when none is supplied; a supplied `blockedAt` wins. `POST /tasks/:id/unblock` returns it to `pending`, clears `blockedReason`/`blockedAt`, and it then appears in `?ready=true`.

### Task priority

`Task.priority` is one of `low`, `medium`, or `high`; a new task without one defaults to `medium`. The column is a plain string (no DB enum) and the values are validated by the shared module `task-store/src/priority.ts`. Legacy values are normalized to the enum (`urgent`/`critical`/`high` → `high`, `low` → `low`, everything else → `medium`).

**Who sets it.** Patrol fix skills and `test-fix` write `low`, since a coverage or entropy finding is not urgent. `plan-session` stamps the session's default (`medium`) onto its tasks and sets `high` only when the engineer asks for it. Priority lives on the task, not the session.

**PR inheritance.** A pull request has no priority column. `GET /prs?ready=true` derives it on read as the highest priority among the tasks linked to the PR; a PR with no linked task counts as `medium`.

**Ranking.** The loop orders ready work by priority (`high` > `medium` > `low`), then oldest first. See `agent/src/coding/work-selector.ts`.

**Low aging.** A `low` item at least 7 days old competes as `medium`, so low-priority work cannot starve. `high` never ages. Set `SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS` to change the threshold; an invalid or negative value falls back to 7.

### Task kind

`Task.kind` is a `TaskKind` enum — `dev` (the default), `prd`, `initiative`, `idea`, or `command` — recording what a task *is*, as
opposed to what state it's in:

| `kind` | Meaning | Dispatched as |
|---|---|---|
| `dev` | An ordinary work item. The default, and what every row created before the enum existed was backfilled to. | `/shipwright:dev-task {id}` |
| `prd` | A product spec awaiting an autonomous planning pass. Never part of the `?ready=true` set — a PRD task has no dependency graph to resolve and must not be picked up as dev work. | `/shipwright:plan-session {repo} {session} --autonomous {id}` |
| `initiative` | Early-stage idea or initiative not yet ready for planning. Never part of the `?ready=true` set and never executed as regular work. Can be closed out after planning via `--initiative`. | `/shipwright:plan-session {repo} {session} --initiative {id}` or `/shipwright:prd {session} --initiative {id}` (close-out only) |
| `idea` | Brainstorm or concept pending review and scoping. Never part of the `?ready=true` set and never executed as regular work. Can be closed out after planning via `--initiative`. | `/shipwright:plan-session {repo} {session} --initiative {id}` or `/shipwright:prd {session} --initiative {id}` (close-out only) |
| `command` | A system cron's command-style work. Never part of the `?ready=true` set and never goes through `pr_open`; closed via `POST /tasks/{id}/complete` or `POST /tasks/{id}/fail` (see the **Command tasks** note below the table). | `/shipwright:dev-command {id}` (dispatched by the `shipwright-command` cron through `shipwright-loop`) |

Filter on it with `?kind=dev` / `?kind=prd` / `?kind=initiative` / `?kind=idea` / `?kind=command`; `agent/src/coding/check-plan.ts` collects the plan phase's
candidates with `?kind=prd&status=pending`. A PRD task is deliberately excluded from `?ready=true` —
it has no dependency graph to resolve and must not be picked up as dev work. Initiative and idea tasks
are also excluded from `?ready=true` as they are not yet planned work.
An initiative or idea task can be closed out by the plan that fulfils it: `/shipwright:plan-session {repo} {session} --initiative {id}` PATCHes it to `done` (with `source: planning/{session}/PLAN.md` and `planDocumentId` set to the plan document) after the bulk task write succeeds. When the initiative is already closed (for example `/prd` closed it first), plan-session leaves `status` and `source` alone and still sets `planDocumentId`. `/shipwright:prd {session} --initiative {id}` does the same after the spec is finalized (with `source: planning/{session}/SPEC-{NNNN}.md`, or `planning/{session}/PRODUCT-SPEC.md` for spec 1, and `specDocumentId` linking the registered spec document). Wrong kind, already-closed, missing, or failed PATCH only warns — it never fails the session.

`autonomousPlanSession` was a boolean predecessor to `kind` (TKD-1.1 introduced `kind` alongside it
for a transition window; TKD-1.3 dropped the legacy column, field, and query filter once every
writer — squadron (TKD-1.2) included — moved onto `kind`). `kind: "prd"` is now the only spelling;
there is no dual-accept normalization and `?autonomousPlanSession=` is no longer a recognized
filter.

### Dependency satisfaction rules

When `GET /tasks?ready=true` evaluates whether a task is eligible to run, it checks whether all of the task's dependencies are "satisfied." A task's dependencies are specified in its `dependencies` array (a list of task IDs). An entry may carry a per-edge status gate, `ID@released` or `ID@deployed` (see [per-edge gates](#per-edge-status-gates)); an unflagged entry is satisfied when its task meets one of these conditions:

1. **Terminal status** — the dependency's `status` is `merged`, `done`, `deployed`, `released`, or `cancelled`. These statuses indicate the dependency is complete and no longer blocking.

2. **Same-branch bundled** — the dependency has `status = pr_open` or `status = approved` AND its `branch` field equals the requesting task's `branch` AND its `repo` equals the requesting task's `repo`. This indicates both tasks are part of the same feature branch and their PRs are bundled together in the queue (reviewed/approved as a unit). Not applied when the branch is listed as `unbundled` in the repo's `.shipwright/branches.json` — see [Unbundled branches](./task-store-pr-tracking.md#unbundled-branches-shipwrightbranchesjson); there the dependency must be merged, as in rule 3.

3. **Cross-branch merged PR** — the dependency has `status = pr_open` AND its `pr` field is set (not null) AND the referenced GitHub PR number is merged in the repository. This indicates a dependency from another branch whose work has landed.

4. **Any other status is not satisfied.** If a dependency does not match one of the three rules above (e.g., it has `status = pending`, `status = blocked`, or is `pr_open` on a different branch with no PR link), the task cannot run — the dependency is unsatisfied and the task is excluded from `?ready=true` results.

#### Per-edge status gates

An edge can require a specific deployment stage instead of the default rules above. Write the dependency entry as `ID@released` or `ID@deployed`:

- The edge is satisfied only when the dependency's `status` is exactly the flagged status, or is `done` or `cancelled`.
- A flagged edge bypasses rules 1–3 above, including same-branch bundling and the cross-branch merged-PR check. A dependency at `merged` with no `releasedAt` / `deployedAt` does not satisfy `ID@released` or `ID@deployed`.
- The gates key off timestamps, not the exact status. `releasedAt` means the change shipped in a release; `deployedAt` means it is running in the deployed environment. `ID@released` is satisfied when the dependency's status is closed (`released`, `deployed`, `done` or `merged`) and `releasedAt` is set; `ID@deployed` likewise needs `deployedAt`. A `deployed` task has shipped, so it satisfies `@released` whether or not `releasedAt` is set (and `@deployed` as well), a `released` task with no `deployedAt` satisfies only `@released`, and a `merged` task with neither timestamp satisfies neither. For compatibility, a dependency whose status equals the gate satisfies it even if its timestamp was never stamped (rows from before this rule), and `done` / `cancelled` satisfy every flagged edge.
- Moving a task to `deployed` (PATCH, `PATCH /tasks/by-pr`, or unblock) keeps any `releasedAt`; a task that skips `released` gets both `releasedAt` and `deployedAt` stamped. A timestamp supplied in the request wins. The ready filter, `blockedBy`, the session rollup and the admin mirror (`admin/src/coding/parse-dependency.ts`, checked by a parity test) all apply this one rule.
- Only the suffixes `@released` and `@deployed` are recognized. Any other `@` suffix is treated as part of the id, so the entry resolves to an unknown dependency and blocks the task.
- Consumers parse entries with `parseDependency()` in `task-store/src/dependency.ts` (the admin UI mirrors it in `admin/src/coding/parse-dependency.ts`). Blocked-by reporting emits the same `dependency` entries for flagged edges as for unflagged ones.

### PR tracking & dispatch guards

PR origin metrics, verification checks, review passes, skip tracking (reason-aware auto-block), the same-branch exclusivity guard, and the session archive sweep are documented in [`task-store-pr-tracking.md`](./task-store-pr-tracking.md).

`GET /verification-checks/summary?from=&to=` returns verification checks counted by check name and status in one request: `{ from, to, checks: [{ checkName, status, count }] }` over `at` in `[from, to)`. Both bounds are required ISO timestamps (`400` if malformed or inverted). Agent tokens see only their account and token repos; admin tokens may narrow with `?accountId=`. It is off the MCP surface.

### Review passes

`POST /prs/:id/review-passes` records one review pass on a PR in one transaction: a `ReviewerOutcome` row per configured reviewer (`reviewerType`, `model`, and `returnedCount` / `survivedCount` / `postedCount`, zero stored as `0`, plus the pass `verdict` and `totalFindings`) and a `ReviewFinding` row per merged finding (`reviewers`, `verification` of `verified` / `dropped` / `unverified`, `posted`, `file`, `line`, `title`, `commentId`). The pass is keyed by the PR record plus the reviewed `commitSha`, or `reviewCycle` when no commit is sent: re-sending a pass replaces it (no duplicates, `200`), a new commit is a new pass (`201`). `GET /prs/:id/review-passes` reads them back. These tables are separate from the `PrFinding` findings ledger, which this path never writes, and both routes are off the MCP surface. `GET /review-findings` lists the finding rows for an export; it takes optional `severity`, `category`, `reviewer` and `verification` filters (the summary's group values, e.g. `not recorded`, `verified, not posted`), ANDed, with `total` counting the filtered set. `GET /gate-events` lists PR gate events with their PR's repo and number. `GET /adherence-facts` returns the tasks and PR records the admin adherence report scores, with each task's verification checks and each PR's gate events joined server-side, paged by an explicit cursor. Details in [`task-store-quality-recording.md`](./task-store-quality-recording.md#review-passes).

### Required-dispatch gate outcomes

After a gated `review` or `dev-task` run, the loop records whether the run made every required subagent dispatch. `POST /prs/:id/gate` records it on the PR record (review runs) and `POST /tasks/:id/gate` on the task (dev-task runs).

Request body: `{ "phase": "review" | "dev-task", "outcome": "pass" | "miss" | "exempt", "missing"?: ["<agent type>"], "mode"?: "report" | "enforce", "reason"?: "<text>" }`.

- A `miss` must name at least one `missing` type; `pass` and `exempt` must name none. `missing` defaults to `[]`. `reason` says why an `exempt` run was exempt (for example `silent`).
- An unknown `phase`, `outcome` or `mode`, or `missing` types that don't fit the outcome, is a `400`. An unknown id is a `404`, as is a record in another account or outside an agent token's repo scope.
- Each call appends one event row (`PullRequestEvent` or `TaskEvent`) with `field: "gate"`, `method: "recordGate"`, the caller as `actor` (the agent id, or `system` for an admin token) and the outcome as JSON in `newValue`, e.g. `{"phase":"review","outcome":"miss","missing":["shipwright:code-reviewer"],"mode":"report"}`. Read them back with `GET /prs/:id/events` or `GET /tasks/:id/events`.
- `mode` is `report` (the default) or `enforce`. In report mode the event is the only write: `blocked`, `blockedReason`, `reviewState` and the task's `status` are never changed. The response is the record as it stands.
- In `enforce` mode the call also updates state through the regular blocking columns, in the same transaction as the event writes. There is no miss-counter column: the consecutive-miss count is derived from the record's own gate events (trailing `miss` events since the last `pass`; `exempt` events are ignored), counting only events before the current call. `PullRequestEvent` rows for `/prs/:id/gate`, `TaskEvent` rows for `/tasks/:id/gate`:
  - `pass`: clears a PR block (`blocked`, `blockedReason`, `blockedAt`) only when its `blockedReason` starts with `gate:`; a block set by anything else (skips, CI failures, a human) is left alone. `exempt`: nothing changes.
  - First `miss` (no earlier misses): a `review` miss on a PR sets `reviewState` to `pending`, withdrawing the review so it is re-run. A `dev-task` miss sets `blocked=true`, `blockedReason` `gate: dev-task missing <types>` and `blockedAt` on the PR (it does not overwrite an existing block). On `/tasks/:id/gate` this is written to the task's PullRequest (matched by account, `repo` and `pr`); the task itself keeps its status. A task with no PR yet has nowhere to block, so only the events change. A `review` miss on `/tasks/:id/gate` has no task-level state; use the PR route for review gates.
  - Second consecutive `miss` (later misses stay blocked): the record is blocked with a reason naming the phase and missing types (`gate: <phase> missing <types> (<n> consecutive misses; no further automatic attempt)`). A PR gets `blocked=true`, `blockedReason` and `blockedAt`. A task gets `status: blocked`, `blockedReason` and `blockedAt` (a task already in a closed status keeps its status), and its PR is blocked the same way. A blocked record is not re-dispatched, so there is no third automatic attempt; a human clears it with `unblock`. Because the count comes from events, `unblock` does not reset it: one further miss re-blocks the item until a `pass` is recorded.
  - A pass on `/tasks/:id/gate` also clears a `gate:` block on the task's PR. A dev-task pass on `/prs/:id/gate` clears a `gate:` block on that PR.
  - History: besides the `gate` event (its JSON `mode` is `enforce`), each changed column gets its own event row with `method: "recordGate"` and the old and new value, for example `reviewState` `posted` to `pending`, `blocked`, `blockedReason`, `blockedAt` (and `status` for a task). `GET /prs/:id/events` therefore shows why a review was withdrawn.
  - Concurrent enforce calls on one record serialize on a row lock (`SELECT ... FOR UPDATE`), so each sees the earlier call's event and no miss is lost.
  - Response: the record, with `gateMissCount` set to the derived consecutive-miss count after this call (`1` on a first miss, `2`+ on later misses, `0` after a `pass`; an `exempt` keeps the prior count). The agent's first-miss reaction (review dismiss/comment, dev-task retry prompt) acts only when it is `1`.
  - Enforce mode needs no migration; it only drives columns that already exist. The legacy hold and miss-counter columns are no longer read or written (an enforce-mode gate response overrides `gateMissCount` with the derived count, as above).

### Gate modes and miss handling (operator notes)

The loop's gate mode is the `SHIPWRIGHT_LOOP_DISPATCH_GATE` env var on the agent ([configuration-agent.md](./configuration-agent.md)); the route's `mode` field carries it.

| Mode | Effect |
|---|---|
| `off` | Nothing is evaluated or recorded. |
| `report` (default) | Records a `pass`/`miss`/`exempt` event only; no PR or task state changes. |
| `enforce` | Also acts on a miss, as below. |

- **Roll out report-first.** Run an agent in `report` and read the miss rate in the adherence report's `gate` block before switching it to `enforce`.
- **First miss:** a review run withdraws the review (`reviewState` back to `pending`); a dev-task run blocks the PR (`blocked: true`, `blockedReason` `gate: dev-task missing <types>`) and the next dispatch carries a retry prompt. A passing run clears a `gate:` block.
- **Second consecutive miss:** the task (`status: blocked`) or PR (`blocked: true`) gets `blockedReason` `gate: <phase> missing <types> (...)`. No third automatic attempt; `/shipwright:unblock` shows the phase and missing types, and a human retries or abandons.
- **Switch an agent's mode:** set `SHIPWRIGHT_LOOP_DISPATCH_GATE` to `off`, `report` or `enforce` in that agent's environment. It is read on every run, so no restart is needed; an unset or unknown value is `report`.

### Marking merged tasks deployed or released by PR

`PATCH /tasks/by-pr` is for external deployment/release automation that knows PR numbers, not task ids.

Request body: `{ "repo": "org/repo", "prNumbers": [101, 102], "status": "deployed" | "released", "at"?: "<ISO timestamp>" }`.

- `prNumbers` must hold 1 to 100 positive integers; an empty list, an over-large batch, a non-integer entry, an unknown `status` (only `deployed` and `released` are accepted), a malformed `repo` or an unparseable `at` is a `400`.
- Every task of `repo` whose `pr` is listed is considered. Only tasks currently `merged` transition: they get the requested `status` and `deployedAt` / `releasedAt` set to `at` (default: now), with TaskEvent audit rows.
- Idempotent: a task already at the requested `status` is reported under `unchanged` and left untouched, so repeating a call is safe.
- Tasks in any other status (`pr_open`, `approved`, `blocked`, `done`, ...) are never modified and are reported under `skipped` with their current status. Note that a task already `deployed` is `skipped` (not `unchanged`) when `released` is requested, and vice versa.
- Everything runs in one transaction (including the single `task.write` webhook dispatch): a bundle of tasks on one PR is updated all-or-nothing. A task changing status concurrently aborts the call with `409`; retry.
- Scope: agent tokens may only target a `repo` in their repo scope (`403` otherwise) and only see tasks of their own account; admin tokens are unrestricted or narrowed with `?accountId=`.

Response: `{ "updated": ["<id>"], "unchanged": ["<id>"], "skipped": [{ "id": "<id>", "status": "pr_open" }] }`.

The manual two-request alternative is `GET /tasks?pr=<n>&repo=<org/repo>` to find the task ids, then `PATCH /tasks/:id` with `{ "status": "deployed", "deployedAt": "<ISO>" }` (or `released` / `releasedAt`) per task; `PATCH /tasks/by-pr` replaces that with one atomic request.

### Status lists, `idPrefix` and `q` on `GET /tasks`

`?status=pending,blocked` matches any listed status (comma-separated; items are trimmed and empty items skipped). An unknown item is a `400` (`invalid status: '<value>'`), as is a list with no items. `status` takes precedence over `?state=`. `?idPrefix=ABC-1.` keeps tasks whose id starts with the prefix (case-sensitive) and `?q=login` keeps tasks whose title contains the text (case-insensitive). All three are additive, compose with every other filter, and change nothing when absent. `?idPrefix` and `?q` also narrow `?ready=true` / `?state=ready|blocked` (as in-memory post-filters, like `session`); `?status` is still ignored there.

### Keyset paging on `GET /tasks`

`GET /tasks` returns `{ tasks, total, limit, nextCursor, scopeDegraded }`. Results are ordered by `(createdAt, id)` (both reversed for `sort=desc`), so rows sharing a `createdAt` page deterministically. `nextCursor` is an opaque string encoding the last returned row's `(createdAt, id)`; pass it back as `?cursor=` to get the next page (`WHERE createdAt > c OR (createdAt = c AND id > i)`, comparisons flipped for `sort=desc`), or `null` on the last page. The cursor is only a position, not a row lookup, so it keeps working if that row is deleted or no longer matches the filters. `total` still counts the whole filtered set. `?offset` is no longer accepted (removed in TPG-3.1): on `GET /tasks` and `GET /sessions` it is a `400` as an unknown query parameter, and a malformed cursor is a `400`. `?ready=true` / `?state=ready` and `?state=blocked` are unpaginated by default and return `nextCursor: null`; send `?limit` and/or `?cursor` and they are keyset-paged over the already-resolved set by `(createdAt, id)` (ascending; `sort=desc` reverses `state=blocked`), with `total` the full match count and `nextCursor` as above (`paginateKeyset` in `task-service.ts`). `?blockedReasonCode=<code>` (exact match on `blockedReasonCode`) filters the paginated list, `?state=blocked` and `?state=ready` alike and composes with each one's other filters, including the admin-only `repos`. `?agentId=<id>` (repeatable, comma-separated values also accepted; any caller) keeps tasks whose `assignee` OR `claimedBy` is any of the given agent ids. It only narrows (ANDed with every other filter and with `limit`/`cursor`; `total` is the filtered count) and also narrows `?state=ready|blocked` (post-filter before paging); the admin Tasks page resolves its agent-name filter to ids and sends them this way. `?excludeKind=<kind>` drops tasks of one kind (the admin Tasks table sends `idea` unless Show ideas is on); it narrows the paginated list, `?state=ready` and `?state=blocked` alike and is ignored when `?kind=` is also given. The admin-only `scopeAgentIds`/`scopeRepos` apply to the paginated list only (not `?state=ready|blocked`); their admin-only rule is enforced in `TaskService.list` (a non-admin principal gets a `400`). `GET /tasks/:id` accepts the same two params (admin-token only, `400` for an agent token, enforced in `TaskService.get`): a task whose assignee is not in `scopeAgentIds` and whose repo is not in `scopeRepos` answers the same `404` as a missing task, and an empty scope matches nothing. `GET /prs/:id` accepts admin-only `scopeRepos` the same way (out-of-scope is the masking `404`, agent token `400`), and the `?repos=` narrowing of ready/blocked is applied in the service (`repoIn`). The codec lives in `task-store/src/lib/cursor.ts`.

Every task read (`GET /tasks`, `GET /tasks/:id`, the ready/blocked views) also carries a derived `state` (`ready`, `in_progress`, `blocked` or `closed`; additive, read-only): closed is a terminal status, blocked is `status=blocked` or any `blockedBy` entry, in_progress is `in_progress`/`pr_open`/`approved` with no blockers, ready is the rest. `classifyTaskState` in `task-store/src/task-state.ts` is the single definition; together with the session rollup (`state`, `waitingSince`, `waitingTasks` on `GET /sessions`; plus `totalHours`, the sum of task `hours` with null as 0, and `distinctLayers`, the count of distinct non-empty task `layer` values, both over every task in the session and matching the admin session page's Est. Hours and Layers cards) and `?column=` it is what the admin UI renders, and the admin derives none of it.

`GET /tasks?fields=a,b` projects each record to exactly `id` plus the named fields, so list-heavy callers (dashboards) stop paying for wide rows. The envelope (`tasks`, `total`, `limit`, `nextCursor`, `scopeDegraded`) is unchanged. Any Task column is accepted, plus the derived `blockedBy`, `state`, `owner`, `ownerId` and `ownerType`; an unknown field is a `400` naming it. Stored columns are selected at the database query, and derived fields are computed only when requested (`blockedBy` loads dependencies; the owner fields read the session). The keyset cursor columns `(createdAt, id)` are always selected internally and stripped from the output unless requested, so paging is identical with or without them. With `fields`, `limit` may be up to 1000 (a larger value is a `400`); without `fields` nothing changes, byte for byte. `?ready=true` and `?state=blocked` accept `fields` too, applied in memory to the already-computed rows. The parse/select/strip logic is generic and lives in `task-store/src/lib/fields-projection.ts` (a per-resource `FieldsSpec` lists stored columns, derived fields with the columns they need, the always-present id and the sort fields); `GET /tasks` supplies its spec as `TASK_FIELDS_SPEC` in `task-store/src/routes/tasks.ts`.

`?hasPr=true|false` keeps only tasks whose `pr` is set (`true`) or unset (`false`). It is additive, ANDs with every other filter (including `state=ready|blocked`), and leaves responses unchanged when omitted; any other value is a `400`.

**Claim freshness on reads.** `GET /tasks` and `GET /tasks/:id` (and `GET /prs`, `GET /prs/:id`) return two derived, unstored fields: `claimState` (`fresh`, `aging`, `stale` or `none`) and `claimExpiresAt` (ISO timestamp, or `null` when `none`). Both come from `heartbeatAt ?? claimedAt` and the store's claim TTL (`SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS`, default 65 minutes): `fresh` below half the TTL, `aging` from half the TTL up to the TTL, `stale` once the age reaches the TTL (an age exactly equal to the TTL is `stale`), `none` with no claim timestamp. `claimExpiresAt` is that timestamp plus the TTL. They are additive; with `?fields=` they are returned only when named. The pure function is `claimState()` in `task-store/src/claim-state.ts`.

`?column=planning|ideas|queued|in_progress|blocked` returns exactly the tasks `bucketTaskColumn` (`task-store/src/task-state.ts`) places in that column (an unknown value is a `400`). Closed tasks are in no column; `blocked` covers `status=blocked`, `hitl`, unmet dependencies and tasks whose joined `PullRequest` (same `repo` + PR number) is `blocked`. It composes with `limit`/`cursor`, and `total` is the exact size of the column. Dependency- and PR-blocked sets are resolved up front and fed to the query as id / (repo, pr) lists.

### Cursor paging on the other list endpoints

Every other list route that takes `?limit` also accepts `?cursor=` and returns `nextCursor` beside its unchanged array key: `GET /prs` (`prs`), `GET /prs/:id/events` and `GET /tasks/:id/events` (`events`), `GET /sessions` (`sessions`), `GET /verification-checks` (`checks`), `GET /coverage-snapshots` (`snapshots`), `GET /readiness-snapshots` (`snapshots`), `GET /cron-runs` (`runs`), `GET /patrol-findings` (`findings`) and `GET /system-crons/:id/triggers` (`triggers`). `nextCursor` is opaque and `null` on the last page; follow it until `null`. A malformed cursor is a `400`. `?offset` has been removed from every list route; see the migration note. Keyset orders: PRs `(createdAt, id)`; events and verification checks `(at, id)` (verification-checks `desc` for the repo+checkName mode); coverage and readiness snapshots `(measuredAt desc, id desc)`; cron runs `(finishedAt desc, id desc)`; patrol findings `(lastSeen desc, id desc)`; triggers `(scheduledFor desc, id desc)`. Lists whose order is derived in memory — `/sessions` and `GET /prs?blocked=true` — wrap an internal offset in the cursor. A guard test (`task-store/src/list-cursor-guard.unit.test.ts`) fails if any GET route taking `limit` omits `cursor` or `nextCursor`.

`GET /prs?fields=a,b` works the same way as on `GET /tasks`: each PR is projected to exactly `id` plus the named fields, the envelope (`prs`, `total`, `limit`, `nextCursor`) is unchanged, and an unknown field is a `400` naming it. Any PullRequest column is accepted, plus the `findings` and `events` relations (the joins are skipped unless named) and the derived `strictPerfect` (computed only when named; see [`task-store-quality-recording.md`](./task-store-quality-recording.md#outcome-fields)). With `fields`, `limit` may be up to 1000 (a larger value is a `400`); without it nothing changes. The keyset columns `(createdAt, id)` are selected internally and stripped unless requested. `?blocked=true` filters in memory and wraps an offset in the cursor; with `fields` the columns that filter needs (`accountId`, `repo`, `prNumber`, `blocked`) are also selected internally and stripped from the output, so the offset cursor and paging are identical with or without `fields`. `?ready=true` composes as usual. The spec is `PR_FIELDS_SPEC` in `task-store/src/routes/prs.ts`, built on the shared `task-store/src/lib/fields-projection.ts`.

### Agent repo scoping on `GET /tasks`

An agent token never sees the whole account's task list. When the token carries an agent id and a repo scope, `TaskService.list(principal, filters)` replaces the plain `assignee` filter with an OR clause (the agent scope is derived from the Principal by `agentScopeFromPrincipal` in `task-store/src/access-policy.ts` and applied in `list` when the principal has repos): tasks assigned to that agent, **or** any task whose `repo` is in the agent's repos. `?repo=` and the other filters still AND-narrow on top, and the account scope applies to every result. An agent token with no repo scope falls back to its own tasks only (`effectiveFilters` drops a caller-supplied `assignee`).

So the same `GET /tasks?source=system-cron` legitimately returns different counts per agent (8, 16 and 22 tasks for three agents in SCM-8's investigation): each agent's repo list differs. These counts are correct for that agent and must not be quoted as totals. Client-facing numbers come from the metrics service, which reads with its own account-wide `METRICS_TASK_STORE_TOKEN` (admin token, no agent scope) and states its repo scope; see [`/metrics/system-crons`](./metrics.md#metricssystem-crons-scope-and-bucket-rules).

### System crons

System crons are per account. Each account has every **built-in** cron plus any **custom** crons it created; the same `id` may exist in several accounts. A cron has a lowercase-slug `id`, `name`, `schedule` (5-field cron), `timezone` (always `UTC`; create and update accept only the literal `UTC`, anything else is `422`), `enabled`, `enabledAt` (stamped on each disabled→enabled flip, `null` while disabled), `titleTemplate`, `descriptionTemplate`, `repoScope` (`"all"` or `"selected"`, default `"all"`), `repos` (array of `org/repo` entries, only meaningful when `repoScope` is `"selected"`), `createdAt`/`updatedAt` and `builtIn`.

- **Built-in crons** are the eight ids in `DEFAULT_SYSTEM_CRONS` (`task-store/src/system-cron-service.ts`). Their `name`, `schedule`, `timezone` and both templates always come from that list and are never read from a stored row, so a change in code reaches every account on the next read. An account stores only `enabled`, `enabledAt`, `repoScope` and `repos` for a built-in, in a `SystemCronDefinition` row keyed by `(accountId, id)`. An account with no row for a built-in has it disabled with scope `all` (`createdAt` and `updatedAt` are `null`); enabling, disabling or scoping it creates the row. One pure resolver (`resolveSystemCron`) combines the built-in with the account's row, or none. Nothing is seeded at boot: a fresh database holds no cron rows, and existing rows keep their `enabled`, `enabledAt` and scope. The eight: `docs-freshness` (`0 7 * * *`, `/shipwright:research-docs --auto --repo {repo}`), `test-readiness` (`0 6 * * *`, `/shipwright:test-readiness --repo {repo} --full --publish`), `agent-readiness` (`0 8 * * *`, `/shipwright:agent-readiness --repo {repo}`), and the five patrols, each chaining its commands with `--repo {repo}` in one task: `entropy-patrol` (`0 4 * * 1`, entropy-scan then entropy-fix), `environments` (`0 3 * * 1`, environments-scan then environments-fix), `security-patrol` (`0 6 * * *`, security-scan then security-fix), `duplication-patrol` (`0 5 * * 1`, duplication-scan then duplication-fix) and `error-patrol` (`0 4 * * *`, error-scan, error-fix, error-resolve, with an instruction to run all three in the same session). The leak patrol is not a system cron: it is an agent-level cron seeded by the coding specialty defaults (see [Leak patrol](./leak-patrol.md)). `duplication-patrol` replaced the consolidation patrol in RDY-6.1: the one-time migration `20261202000000_retire_consolidation_patrol` deleted the old definition and every trigger, run and finding row keyed on its id, so pattern tracking restarts from zero. Operators must enable and scope it (see [`docs/migration.md`](./migration.md)).
- **Custom crons** are created with `POST /system-crons?accountId=` and stored whole. An id already in that account, or a built-in id, is `409`; the same custom id may exist in other accounts.
- `DELETE /system-crons/:id?accountId=` (admin token) removes a custom cron and its trigger rows in one transaction and returns `204`. Tasks the cron already filed are untouched (they hold the id only as `originRef`), and the same id in another account is unaffected. A built-in id is `409` and nothing changes (disable it instead); an id that is not one of the account's custom crons is `404`; no account is `422`.

Routes:

- `GET /system-crons?accountId=` returns every built-in resolved for that account plus its custom crons, ordered by id. An admin token without `?accountId=` gets the resolved crons of every account that has at least one stored row (ordered by id, then account). `?enabled=true|false` filters on the resolved state. An agent token always lists its own account only (a client `?accountId=` is ignored) and its repo scope: a `selected` cron shows only the token's repos and is hidden when none remain; `all` crons, including built-ins the account never touched, stay visible.
- `PATCH /system-crons/:id`, `POST /system-crons/:id/enable`, `/disable`, `/fire`, `GET /system-crons/:id/last-trigger` and `/triggers` act on one `(accountId, id)`: the agent token's account, else the admin token's `?accountId=`, else `422` naming `accountId` (never the default account; nothing is written). There is no lookup of an id across accounts; an id that is neither a built-in nor one of the account's custom crons is `404`. For a built-in, `PATCH` accepts only `repoScope` and `repos`; `name`, `schedule`, `timezone`, `titleTemplate` and `descriptionTemplate` are `422` with a message naming the field. Custom crons keep their editable fields except `timezone`.
- The two by-id `GET` routes are readable by agent tokens, scoped as above (`404` when the cron has no repo in the token's scope); every write route (create, patch, enable, disable, fire) is admin-only and agent tokens get `403`.

The task store does not schedule anything itself: an external scheduler calls `POST /system-crons/:id/fire?accountId=` with `{ "scheduledFor": "<ISO with Z or offset>", "repos": ["org/repo", ...] }` (an empty `repos` claims the slot with no tasks).

- Each `(accountId, id, scheduledFor)` slot is claimed exactly once via a `SystemCronTrigger` row (unique on `accountId` + `cronId` + `scheduledFor`). `scheduledFor` is normalized to whole-second UTC.
- The claiming call creates, in the same transaction, one `pending` task per distinct repo that has no open scan task in that account (a task in the account with `source: "system-cron"`, the same `originRef` (the cron id) and status `pending`, `in_progress` or `blocked`; tasks from downstream skills such as security-fix share the `originRef` but have another source and do not count), so at most one open scan task exists per (account, cron, repo); an open task in another account does not stop it. Each task is: kind `dev`, `hitl: false`, no assignee, `source: "system-cron"`, the cron's account, id `SC-{id}-{slot}-{owner}-{repo}` for the bootstrap account (the standalone account when the store runs in standalone mode via `SHIPWRIGHT_TASK_STORE_ACCOUNT_ID` with no admin account lookup, else `default`) or `SC-{id}-{slot}-{accountId}-{owner}-{repo}` for any other account, and branch `feat/{id}` (the task id lowercased). The slot is the compact UTC form `YYYYMMDDTHHMMSSZ` (e.g. `2026-11-14T09:00:00Z` → `20261114T090000Z`). Ids outside the bootstrap account carry the account, so the same cron firing the same slot for the same repo in two accounts creates one task in each without colliding.
- Title and description come from the cron's templates (for a built-in, always the ones in code) by plain `{repo}` substitution (the full `org/repo`). Nothing else is evaluated, so `${x}`, `{{x}}` and `{other}` stay literal.
- Response: `201 { "claimed": true, "taskIds": [...] }` for the winner; `200 { "claimed": false, "taskIds": [] }` when the slot was already claimed or a concurrent call won. A fire takes a Postgres advisory lock on the account plus cron id (`hashtext(accountId || ':' || id)`) first; if another fire for the same account and cron holds it, the call returns `claimed: false` and writes nothing (no trigger row), so the slot is retried next tick. When every repo is skipped for an open scan task the slot is still claimed (`201`) with `taskIds: []`, trigger `taskCount` 0 and no `task.write` webhook. A failed fire rolls back the claim along with the tasks, so retrying is always safe. A disabled cron (including a built-in the account never enabled) is `409`.
- `GET /system-crons/:id/last-trigger` returns `{ "scheduledFor": <max claimed slot in the account> | null }`.

The scheduler is the admin's `system-cron-scheduler` background pass (`admin/src/coding/system-cron-scheduler.ts`, every 60s; registered when the task store is configured). Each tick it lists enabled crons across accounts (`GET /system-crons?enabled=true`, resolved per account, each carrying its `accountId`), reads each one's last trigger and fires it with that `?accountId=`, and computes the due slots strictly after `max(last-trigger, enabledAt)` and up to now, evaluated in the definition's timezone (`system-cron-schedule.ts`; standard 5-field cron, Vixie day-of-month/day-of-week OR rule). So a never-fired or re-enabled definition fires no backlog, while after downtime or a schedule edit only the latest missed slot fires (earlier ones are skipped, not replayed) and the baseline advances to it. Only when a slot is due does it list repositories, once per owning account, through the GitHub lookup App (archived repos dropped). Each account's listing is then narrowed to repos covered by at least one agent in that account whose shipwright-loop cron is enabled (`listAccountCoveredRepos`, built on `buildEligibilityIndex` and filtered by account; resolved once per account per tick). A `repoScope: "selected"` definition fires only for its `repos` that appear in that narrowed listing (`"all"` uses every covered, unarchived repo). A due slot is always claimed, even when the narrowed set is empty: the scheduler calls `/fire` with `repos: []`, the slot is recorded with `taskCount` 0, and agents added later cause no backlog (only slots after it fire). An error listing repos, resolving coverage or firing for one account is logged with that account's id and does not stop other accounts in the tick. The listing is cache-backed and tolerant per account: an account with no lookup App configured, a never-synced lookup (still syncing, no repos) or a rejected listing is skipped and nothing is recorded for it (logged, other accounts unaffected, the tick is never rejected), while a stale or failed-but-populated snapshot is used with its age logged. It then fires that latest slot; the claim makes N admin replicas safe, and a failed fire records nothing so the next tick retries it.

To query recent claimed slots, use `GET /system-crons/:id/triggers?accountId=&limit=N` (agent and admin tokens; the account's slots only; returns `{ triggers: [...], nextCursor }`, and `&cursor=` pages through older slots). Triggers are sorted newest first by `scheduledFor` (tie-break: `createdAt` desc), capped at `limit` (1–50, default 5). Each trigger object contains `scheduledFor` (ISO timestamp of the slot), `claimedAt` (when the slot was claimed), and `taskCount` (number of tasks created for that slot). This is read-only and does not record skipped ticks.

### Finding routing (auto / review / plan)

Patrol and system-cron fix skills route every finding one of three ways, so a human is involved only where judgment is needed and agents still do the execution. Every routed task carries `originKind: "cron"`, `originRef` = the system-cron definition id, and `repo`, and the run's `RepoCronRun.metrics` count `auto`, `review` and `plan` separately.

| Route | Task shape | Who acts |
|---|---|---|
| **auto** (obvious fix) | `kind: dev`, `status: pending`, `hitl: false` | Agents scoped to the repo execute it through the normal loop |
| **review** (non-obvious fix) | `kind: dev`, created `status: blocked` with `blockedReason` starting `needs-review:` and holding the specific question for the human. Never `hitl: true` | A human answers, optionally edits the description, and calls `POST /tasks/{id}/unblock`; the task then enters `?ready=true` and agents execute it |
| **plan** (bigger than one task) | `kind: prd`, `hitl: true`, description = draft problem statement plus the findings | A human runs it through `/shipwright:prd` or `/shipwright:plan-session`, which produces agent-executable tasks. The autonomous plan phase skips it because it is `hitl: true` |

**Human-only exceptions.** Two dev tasks keep `hitl: true` and go to `/shipwright:hitl`: credential rotation or revocation findings (security-fix), because no agent can rotate a credential; and the branch-protection settings task (test-fix), filed `status: pending` with a `## Human steps` section and no coding, because an agent may lack permission to read or change branch protection. The settings task is emitted only when a repo first sets up, or switches to, the required `CI` check. These are the only uses of `hitl: true` on a dev finding.

A review task is created directly in `blocked` (see "Create-as-blocked" above), so it is never briefly ready.

`duplication-fix` routes a pattern, not a single task: `auto` and `review` queue a dependency chain of single-PR tasks, and `plan` is for a migration whose tasks cannot be written up front ([`duplication.md`](./duplication.md#what-duplication-fix-does)).

**Pattern findings.** `entropy-fix` takes the route from the pattern's `route` field: `auto` → auto, `review` (the default) → review, `hitl` → plan. Each task's acceptance criteria require removing the fixed entries from the pattern's baseline in the same PR.

### System-cron contract

Every system cron (docs-freshness, test-readiness, entropy, environments, security, duplication, error, agent-readiness) meets these seven points, and any future cron is held to them. Plan-session treats them as acceptance criteria for a new cron task. Patrol and cron skills link here rather than restating them.

1. **One task per repo.** The admin scheduler queues one task per repo with `--repo {repo}` required. No multi-repo mode, no agent-level cron.
2. **Scan then queue.** One task runs the scan step, then the queue-tasks step.
3. **One run record.** Every run appends one `RepoCronRun` with outcome, commit and metrics. All numbers live there.
4. **Detail placement.** Human-readable detail goes to one concise repo doc per cron, through a PR, only on material change, with no count tables. Machine state goes to the run's `machineState`, never a repo file. Security and error detail stays out of the repo entirely.
5. **Routed findings.** Every queued finding is routed auto / review / plan (see "Finding routing"). `hitl: true` is used only for credential rotation and the branch-protection settings task.
6. **No local state.** No agent-local `state/` files after the one-time import.
7. **Disabled by default.** A built-in cron is disabled in every account until an operator enables and scopes it on the admin system-crons page.

**Agent-level exemption: `learn-dream`.** `learn-dream` is the one cron that is not a system cron. It is an agent cron (`0 3 * * 0`, seeded disabled in `coding-specialty-defaults.ts`) and one run covers every repo the agent's sessions touched, so it takes no `--repo`, queues no per-repo task and writes no `RepoCronRun`; its run history is the agent cron log, and its precheck anchors on the end time of its last successful run there. Points 1 (one task per repo) and 3 (one run record) therefore do not apply. Point 5 applies: every queued candidate is routed `auto` or `review` through `plugins/shipwright/scripts/learn-dream-tasks.ts`, each task carrying a valid repo and branch. Point 7 applies: it is seeded disabled. Points 2, 4 and 6 are met trivially (no repo doc, no local state).

**Exemptions.** `agent-readiness` is a scorer, not a patrol, and is exempt from two points: it queues **no fix tasks** (point 5 does not apply; each failing check is owned and fixed by another cron), and it writes **no repo doc** (point 4's repo doc does not apply; its output is one `ReadinessSnapshot` per commit plus the run record). Its run carries metrics, flat finite numbers `level`, `checks_passing`, `checks_failing`, `checks_unknown` and one `level_<cron_id>` per owning cron (hyphens as underscores, e.g. `level_docs_freshness`), plus `pattern_defaults_on`, `pattern_defaults_extended` and `pattern_defaults_disabled` (omitted when the repo's pattern files do not load), and is linked to its task (`taskId`) and slot (`scheduledFor`). A repo with no owning system cron enabled for it (`agent-readiness` itself does not count) is not scored: the run is `no_op` and no snapshot is written. It still meets the other points: one task per repo, a single scoring step, one run record, no local state, and seeded disabled.

**Command tasks.** A system cron whose work is a command rather than code is filed as `kind: "command"`. It is never part of the `?ready=true` set. Its completion contract differs from a `dev` task: it is claimed, dispatched, and closed via `POST /tasks/{id}/complete` (or `POST /tasks/{id}/fail`), and it never goes through `pr_open`, since it opens no PR.

### Snapshots, runs, findings and block episodes

Coverage snapshots, readiness snapshots, repo cron runs, patrol findings and block episodes (including the `GET /block-episodes` reads) are documented in [`task-store-telemetry.md`](./task-store-telemetry.md). `GET /blocked-summary` (filters: repeatable `repo`, `owner`, `session`) groups the blocked tasks and PRs by reason code, session and repo with counts and a cursor-paged item list ([`task-store-block-episodes.md`](./task-store-block-episodes.md#blocked-summary)).

Each block that opens writes one `BlockEpisode` row, recorded by an optional after-commit `onTransition` callback on `TaskService` and `PullRequestService`. Writes that set a block accept an optional `reasonCode` (stored as `blockedReasonCode`); the seeded reason codes, their resolvers, the field and the callback contract are in [`task-store-block-episodes.md`](./task-store-block-episodes.md).

### Task summaries

`GET /task-summaries/edited-after-planning?repo=&planDocumentId=&from=&to=` (metrics-quality-tab 4.1) returns `{ editedAfterPlanning }`: the number of distinct tasks whose `description` or `model` changed after creation, in one request. It reads the TaskEvent audit trail: every update writes one event per changed audited field and creation writes none, so any `description` or `model` event is a post-creation edit. A task with several edits counts once. `from` and `to` (ISO, inclusive) window the **edit time** (the event's `at`), not the task's `createdAt`, so the number answers "tasks edited in this period". Optional `repo` narrows to one repo, and optional `planDocumentId` narrows to the tasks stamped with one plan document (`Task.planDocumentId`; the back-to-the-plan table's per-plan share); both compose with the window. An empty value is ignored. It is scoped to the caller's account (agent tokens also to their in-scope repos; admin tokens are unrestricted and may narrow with `?accountId=`), so another account's tasks are never counted. `400` on a bad timestamp. It lives under its own prefix, so it never collides with `GET /tasks/:id`, and it is kept off the public MCP tool surface.

### Planning documents (schema)

`PlanDocument` (PLU-2.1) records one planning file per row: `id`, `accountId`, `session` (slug), `kind` (`spec` | `plan`), `number` (specs 1, 2, 3… per session; plans always 1), `repo` (home repo), `path`, `repos` (target `org/repo` list, default empty), optional `prUrl` and `originTaskId`, the optional stamp `pluginVersion`, `model` and `ranBy` (quality-recording 4.1: nullable columns, `NULL` on rows written before migration `20261212020000_add_plan_document_stamp`; first write wins), `createdAt`, `updatedAt`. It is unique on `(accountId, session, kind, number)`. Migration `20261129010000_drop_plan_document_legacy_columns` (session-documents-simplify-2.3) dropped the original `title`, `owner`, `state`, `commitSha` and `plannedAt` columns and the state enum: PR status and planned-ness are derived on read, and the session's owner is the only owner (and ACM-5.2 later dropped the document `ownerId` / `ownerType` too).

The same migration adds nullable, default-free columns to existing tables, so rows written before it read `NULL`: `Session` gains `homeRepo` and the planning lock (`planningLockHolder`, `planningLockExpiresAt`); `Task` gains `planDocumentId`, `specDocumentId`, `originKind` and `originRef`. `session`, `originTaskId` and the Task document ids are plain strings rather than foreign keys, matching `Task.session`. The document service and routes ([Planning documents](#planning-documents)) and the session routes (including the [planning lock](#planning-documents)) read and write the `Session` and `PlanDocument` columns; the task fields are described in [Task provenance](#task-provenance).

### Task provenance

`POST /tasks`, `POST /tasks/bulk` and `PATCH /tasks/:id` accept `planDocumentId`, `specDocumentId`, `originKind` and `originRef`, and every task response returns them (each a string or `null`) along with `ownerId`/`ownerType` of the task's session (see [Owner principal](#owner-principal-ownerid--ownertype)); a task write's `owner` is ignored. They never reuse `assignee` or `claimedBy`, which identify agents, and `source` is unchanged and still written. `GET /tasks` filters on `owner` (an email, resolved to the session owner's principal id) and `ownerId`, `originKind` and `originRef` (exact match, e.g. `?originKind=cron&originRef=test-readiness`). `?createdFrom=` / `?createdTo=` (ISO timestamps, inclusive) bound `createdAt` on the paginated list (not `?state=ready|blocked`). `?anchorFrom=` / `?anchorTo=` (ISO timestamps, inclusive on both ends, `[anchorFrom, anchorTo]`) bound a task's window anchor, `completedAt ?? mergedAt ?? startedAt ?? createdAt` (the first non-null of those, matching the metrics client's `taskAnchor`/`inWindow`), on the same paginated list; an unparseable value is a `400`, and they are ANDed with every other filter. Timestamp columns other than `createdAt` are stored as ISO strings, so the comparison is lexical against the normalized `toISOString()` form of the bound.

`originKind` comes from one registered list, `ORIGIN_KINDS` in `task-store/src/origin-kinds.ts` (`document`, `skill`, `cron`, `human`). The write validator and the `?originKind=` filter schema both read it, so any value a row can hold is a value the filter accepts, and anything else is a `400` on both. Adding a kind means adding it to that one list (the column is a plain string, so no migration). Tasks filed by a system cron write `originKind: "cron"` with `originRef` set to the cron's id (stable, unlike the display name) and no `owner`. Migration `20261118000000_backfill_system_cron_origin` backfills older `source='system-cron'` rows (`originKind='cron'`, `originRef` = the `SystemCronDefinition.id` matched on the `SC-<cronId>-` task-id prefix); other pre-PLU-2.5 rows still read `null`.

`metadata` in a `PATCH /tasks/:id` body is merged, not replaced (RFC 7396 JSON Merge Patch, `task-store/src/merge-patch.ts`): objects merge recursively, a `null` value deletes that key, arrays replace. A `metadata` that is not a JSON object (including `null`) is a `400`. The row is locked while the merge runs, so concurrent writers do not clobber each other; each writer should own one top-level key and send only that key.

### Spec and task trace links

Two links tie a spec to the work it came from and the work it produced. Both reuse the provenance columns above; neither adds a table.

- **Spec to originating task.** A spec registered with `originTaskId` (`POST /documents`, `kind: spec`) links that task: the task's `specDocumentId` is set to the spec, and an open `initiative`, `idea` or `prd` task is closed (`done`, `source` = the spec path). An already-closed task is only linked. A `dev` task, a task of another account, a missing task or one outside an agent's repo scope is left alone. Shared close-out code: `task-store/src/task-close-out.ts`.
- **Task to spec.** `POST /sessions/:slug/plan` sets `specDocumentId` on each created task. One-spec default: when the plan lists exactly one spec, a task naming neither `specNumber` nor `specDocumentId` is linked to it. Multi-spec plans link only tasks that name their spec explicitly, and an explicit link is always kept.

Rules that apply to both:

- **No backfill.** Only writes made after the link logic shipped are linked; existing tasks and specs keep `null`, and a pre-existing task is never relinked by a later plan.
- **Close-outs never block writes.** For `originTaskId` and `closes`, a missing, foreign, `dev`-kind or out-of-scope task is skipped silently. The close-out runs in the caller's transaction, so a failed write leaves the task untouched. The plan's own spec validation still returns `400` and rolls back the whole write: an unregistered spec, a `specNumber` not in `specs`, or a listed spec that no task references.
- **Ordering.** Registering a spec with `originTaskId` and then sending a plan with `closes` for the same task closes it once; the plan only adds `planDocumentId`.
- **Planned-derivation caveat.** A spec is `planned` when some task references it through `specDocumentId`, derived on read and never stamped on the spec. The one-spec default therefore marks a spec planned even for a task only loosely related to it. This is accepted; name `specNumber` per task in a multi-spec plan when precision matters.

### Owner principal (`ownerId` / `ownerType`)

Session is the only owner (ACM-8.6, ACM-5.2). `Session` carries `ownerId` and `ownerType` (`user` | `agent`; ACM-3.1). A `user` principal is `AccountMember.id`, an `agent` principal is `Agent.id`; the allowed types live in `task-store/src/owner-types.ts`. No email owner is stored anywhere: migration `20261130000000_drop_email_owner_columns` dropped `Task.owner`/`ownerId`/`ownerType`, `Session.owner` and `PlanDocument.ownerId`/`ownerType`. Tasks and documents store no owner: every read resolves the owner of the row's session in the same account (`session-owner.ts`, one batched lookup per page). Task responses keep `ownerId`/`ownerType` filled from the session and document responses keep `ownerId`/`ownerType`; a row with no session (or an unknown one) has `null`. The `owner` email field is kept in task and session response shapes for compatibility but is always `null`; the admin UI shows the email by looking up `ownerId`.

An owner email is still accepted as input and resolved to `Session.ownerId`: `POST /documents`, the `plan` object of `POST /sessions/:slug/plan` (both set the principal only when the session has none, first owner wins) and `PATCH /sessions/:slug`. An explicit `ownerId` wins. Otherwise the email is resolved through `GET /principals/by-email` using `SHIPWRIGHT_TASK_STORE_AGENTS_URL` and `SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY`: a match sets id and type, an email with no match (or an outage, timeout or unconfigured lookup) changes nothing and never fails the write, and `owner: null` clears the principal. The lookup runs outside any DB transaction with a 3 second timeout. `GET /tasks?owner=<email>` and `GET /sessions?owner=<email>` resolve the email the same way and filter on `ownerId` (no matching principal matches nothing); `?ownerId=` filters directly. When an `owner` filter is sent, both list responses (including `GET /tasks?ready=true` and `?state=ready|blocked`) also carry `ownerLookup: "ok" | "unavailable"` (absent without `owner`): `ok` when the email resolved or an explicit `ownerId` was sent, `unavailable` when it did not resolve, the lookup failed or timed out, or no lookup is configured, so the result is empty. `POST /tasks`, `POST /tasks/bulk`, `PATCH /tasks/:id` and `PATCH /documents/:id` still accept `owner`, `ownerId` and `ownerType` from older plugins and ignore them (no `400`).

### Token management

All `/tokens` endpoints are admin-only — create, list, update (relabel/rescope), and revoke (soft-delete via `revokedAt`) scoped tokens. See the OpenAPI spec for request/response shapes.

**Read-only tokens.** `POST /tokens` accepts `readOnly?: boolean` (default `false`). A token minted with `readOnly: true` can call any `GET`, `HEAD` or `OPTIONS` route (tasks, PRs, sessions, and so on) but gets `403` on every `POST`, `PATCH` and `DELETE`, including `/tokens` management. The check runs in the bearer auth middleware by HTTP method, so it also covers `POST` routes that only read. The flag is stored in `TaskToken.readOnly` (`NOT NULL DEFAULT false`), so tokens minted before it existed stay writable, and the flag is returned by `GET /tokens`. It cannot be changed after creation: mint a new token instead.

### Health

`GET /health` (liveness — process-alive only) and `GET /health/ready` (readiness — database-aware, used by the Kubernetes `readinessProbe`) require no authentication.

---

## Local setup

For local development or HITL execution, run the setup script from a clone of [app-vitals/shipwright](https://github.com/app-vitals/shipwright) (requires only Docker + curl; idempotent). Run `./scripts/doctor.sh` first to check the other prerequisites (bun, `gh` sign-in, a GitHub remote, git identity); `local-store.sh` runs it for you with `--skip-task-store`, because the task-store env vars do not exist until the store is up.

```bash
./scripts/local-store.sh
```

This script:
1. Boots a local Postgres + task-store container stack
2. Mints an unscoped token (reused on re-run)
3. Writes the env var exports to a file (`~/.shipwright/local-store.env` by default, mode 600) and prints the `source` line to run

Use the exports directly:

```bash
export SHIPWRIGHT_TASK_STORE_URL=http://localhost:3002
export SHIPWRIGHT_TASK_STORE_TOKEN=<token>
```

Or in one command:

```bash
eval "$(./scripts/local-store.sh)"
```

To tear down:

```bash
./scripts/local-store.sh --down
```

---

## Troubleshooting

### `?ready=true` returns empty

If `GET /tasks?ready=true` returns `{ tasks: [], total: 0 }` even though tasks exist, check in order: (1) an unfiltered `?assignee=` query can still exclude tasks assigned elsewhere — use an admin token or drop the filter; (2) `hitl: true` (Type A — requires direct human execution) or (3) `kind` may exclude the task — `kind: "prd"` (a product spec awaiting an autonomous plan session), `kind: "initiative"` (early-stage idea not yet ready for planning), or `kind: "idea"` (brainstorm pending review) are not part of `?ready=true` — query `?status=pending` to check; (4) a same-branch sibling may hold the [exclusivity guard](./task-store-pr-tracking.md#same-branch-exclusivity-guard) — query `?status=in_progress` to check, and note a stale claim (>65 min, no heartbeat) is reaped automatically (three consecutive reaps auto-block the task); (5) [dependencies](#dependency-satisfaction-rules) may be unsatisfied; (6) the queue may simply be empty — confirm with `?status=pending`.

### 401 Unauthorized

The bearer token is missing, malformed, or revoked. Verify `SHIPWRIGHT_TASK_STORE_TOKEN` is set and hasn't been revoked via `DELETE /tokens/:id`. Mint a fresh token with `POST /tokens` (admin token required).

### 400 on writes to a task or PR

Agent tokens are repo-scoped — a write to a task or PR outside the token's configured `repos` is rejected with `400` (`POST /prs/claim`), `403` (`POST /prs/census`, `GET /prs/census/cursor`), or `404` (`/prs/:id/*` routes, indistinguishable from a missing PR). Check the agent's `repos` array (`GET /agents/:id` on the admin service) against the task's `repo` field.

### Tasks not appearing after creation

- **Duplicate `id`** — `POST /tasks/bulk` fails the *entire* batch with `409` when any task's `id` already exists (atomic, all-or-nothing); confirm none of the tasks in the batch already exist under their ID, or drop/rename the colliding one and retry. `POST /tasks` (singular) has no dedicated collision handling — an existing `id` surfaces as an unhandled error, not a clean `409`.
- **Missing `repo` key** — `repo` must be present on every task (`null` is a valid value for unscoped tasks, but the key itself is required).
- **Missing or invalid `status`** — `POST /tasks/bulk` also requires a valid `status` on every task (e.g. `"pending"`); a missing or unrecognized value fails the whole batch with `400`.

---

## See also

- [`task-store-telemetry.md`](./task-store-telemetry.md) — coverage and readiness snapshots, repo cron runs, patrol findings, block episodes and their reads
- [`task-store-pr-tracking.md`](./task-store-pr-tracking.md) — PR origin metrics, verification checks, skip tracking, same-branch guard, session archive sweep
- [`task-store-ci-results.md`](./task-store-ci-results.md) — CI workflow results, verdicts, base-red and the list and summary reads
