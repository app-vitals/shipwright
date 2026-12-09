# Plan: security-audit-phase7a-token-scope-metrics

Phase 7a of an external security audit: narrow the platform credential held by the internal services, and close two issues in the metrics dashboard. Code only: no chart or Helm changes (per-service key issuance is a later phase). Home repo: `app-vitals/shipwright`; second target: `app-vitals/agent`.

## Approach

- The task store and the metrics service each hold a full-admin (`*`) key to the platform admin API but only make read-only lookups. Widen the existing `platform.read` scope to cover those lookups so a narrower key can replace `*`.
- The metrics dashboard shell skips its cookie check for any `Authorization: Bearer` header; remove that bypass.
- The dashboard loads Chart.js from a CDN with no integrity hash and a floating major version; serve a pinned copy from the service.

## Investigation findings

### Platform calls by the two services (all use a `*` key today)

| Caller | Call | Admin-only today |
|---|---|---|
| Task store | `GET /agents/{id}` (scope resolver) | no (any GET works for `platform.read`) |
| Task store | `GET /principals/by-email` | yes |
| Task store | `POST /account-lookup/by-repos` | yes |
| Metrics | `GET /accounts` | yes |
| Metrics | `POST /principals/lookup` | yes |
| Metrics | `GET /agents`, `GET /agents/{id}/crons` | no |
| Metrics | `GET /accounts/users`, `GET /accounts/users/{id}` | route does not exist on the platform (see 2.3) |

### Why the POSTs

`POST /principals/lookup` takes `{ids: [...]}` and `POST /account-lookup/by-repos` takes `{repos: [...]}`. They are batch lookups that use POST to carry a list in the body. Both handlers only read (`findMany`/`findUnique`); no writes. No design note records a different reason.

### Scope decision (decided)

Widen `platform.read` rather than add a new scope. `platform.read` keeps "every GET/HEAD" and gains a small explicit allowlist of read-only POST routes (`/principals/lookup`, `/account-lookup/by-repos`), and the admin-only handlers for `GET /principals/by-email`, `GET /accounts` and `GET /accounts/{id}` accept a platform reader. Account mutation routes stay admin-only. `platform.ops` inherits the reads. Existing monitoring keys gain email/id lookups and the account list (names, plan, counts; no secrets). Decision source: owner, on the grounds that the routes are read-only and POST only carries the body.

### Contract paths

`app-vitals/agent` lists `admin/openapi.json`, `admin/openapi.platform.json` and `admin/src` as contract paths, so task 1.1 triggers the downstream pairing. The change is additive (wider acceptance, no removed or renamed field), so it is safe to deploy standalone. The downstream lookup returned two consumers; each gets a bump task gated on `1.1@released` (`app-vitals/agent` tasks do reach `released`; verified a task with a non-null `releasedAt`).

### 7.1 Dashboard shell bearer bypass

`createSessionMiddleware` is mounted only on `/dashboard` and `/dashboard/*`. Any `Authorization: Bearer x` header skips the cookie check, serving the HTML shell and static assets; the shell embeds the configured admin base URL. No legitimate caller needs it: browsers load pages with the cookie and the JSON endpoints under `/metrics/*` authenticate bearer tokens in their own middleware. The public read-only view is a separate app (`createPublicMetricsApp`, `/public/*`, bound to one repo) that never uses this middleware, so it is unaffected; a test guards it.

### 7.4 Chart.js

The shells (`dashboard-page.ts`, `dashboard/index.html`) load `chart.js@4` from a public CDN with no integrity attribute. Fix: exact-pinned `chart.js` 4.6.3 (MIT) in `metrics/package.json`, served from the service at `/dashboard/chart.js` (and on the public mount), cached for a day. The package ships `dist/chart.umd.min.js` (verified in the 4.6.3 tarball). The e2e stubs already match `**/chart.js**`, so the path keeps them working. The image copies the full source and `node_modules`, so no Dockerfile change is needed.

### 7.2 Metrics session scope `*` (not a task)

Covered by `planning/account-consistency/ROADMAP.md` Phase 2 (allowed-accounts resolver). State when checked: the account-consistency session has 21 tasks, 20 deployed and 1 merged; metrics already resolves allowed accounts per caller. Nothing to duplicate. The 7.1 change is in `lib/session-middleware.ts`, which that work did not touch, so there is no ordering constraint.

### Extra finding: dead user lookup in metrics

Metrics calls `GET /accounts/users/{id}` (and `/accounts/users`) to learn the viewer's role. The platform admin has no such route. With `METRICS_REQUIRE_OWNER_ROLE` off the failure is swallowed and the Settings link is hidden; with it on the call throws. `POST /principals/lookup` already returns `role` for user principals, so task 2.3 switches to it.

## Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| 1.1 | agent | feat: let platform.read call the lookup and account-read routes | none |
| 1.2 | shipwright | chore: adopt the platform.read lookup widening | 1.1@released |
| 1.3 | downstream consumer | chore: adopt the platform.read lookup widening | 1.1@released |
| 2.1 | shipwright | fix: require a cookie session on the dashboard shell | none |
| 2.2 | shipwright | feat: serve a pinned Chart.js from the metrics service | none |
| 2.3 | shipwright | fix: resolve the viewer role through the principal lookup | none |
| 2.4 | shipwright | docs: run the task store and metrics on a platform.read key | 1.2, 2.3 |

```
[START]
  ├─ 1.1 (agent)
  │     ├─ 1.2@released
  │     │     └─ 2.4 (also needs 2.3)
  │     └─ 1.3@released
  ├─ 2.1
  ├─ 2.2
  └─ 2.3
        └─ 2.4
```

Breaking change safety: all tasks are additive or internal. 1.1 widens acceptance only; 2.1 tightens an unauthenticated path nothing relies on; 2.2 replaces an external URL with a local one; 2.3 replaces a call to a nonexistent route. Safe to deploy standalone: yes for each.

HITL scan: no task requires human steps. Issuing the narrower key to each service is a deployment change done in a later phase.

Not carried: per-service key issuance (chart work, later phase); the metrics signing-key change (later phase); metrics session scope (existing account-consistency work).

## Pass 2 — 2026-12-09 — gap found by 2.4 (no new spec)

### Why this pass exists

Task 2.4 (docs: run the task store and metrics on a `platform.read` key) blocked with `requirements_not_met`. Pass 1 asserted that a `platform.read` key was enough for both services. It is not: the metrics client calls two platform routes whose handlers check `isAdmin !== true`.

### Investigation findings (verified against code)

| Service call | Route | `platform.read` today |
|---|---|---|
| Metrics | `GET /agents/all/cron-runs/stats` | 403 (`agents-api.ts` handler checks `isAdmin`) |
| Metrics | `GET /agents/chat-tokens/daily/stats` | 403 (same) |
| Task store | `GET /agents/{id}` (`task-store/src/auth.ts`) | allowed (`isAdminOrSessionMember` includes `isPlatformCaller`; smoke test covers it) |
| Platform | `GET /agents`, `GET /agents/{id}` | allowed, but the OpenAPI descriptions still say "Admin-only" and misled the 2.4 run |

Pass 1's call table was written by hand and listed `GET /agents` and `/agents/{id}/crons` for metrics; the two stats routes the client really calls (`metrics/src/lib/admin-metrics-client.ts`) were never listed. No task verified that the full call set was reachable with a `platform.read` key.

### Design

- 3.1 (agent): the three fleet-wide read handlers (`/agents/all/cron-runs/stats`, `/agents/all/cron-runs/outcomes`, `/agents/chat-tokens/daily/stats`) accept admin or a platform reader (decided: include `outcomes` for symmetry). Read-only; the optional `accountId` filter is unchanged. Correct the stale "Admin-only" route descriptions for `GET /agents` and `GET /agents/{id}`; regenerate both OpenAPI documents; smoke test per route and caller kind (admin, `platform.read`, `platform.ops`, agent key, member session, no auth).
- 3.2 / 3.3: the contract-pairing bump tasks for the two downstream consumers returned by the lookup (branches taken from the lookup response).
- 3.4 (shipwright): the docs task, replacing 2.4. It requires every service call listed in the docs to be checked against the agent route list, not against route descriptions.
- 2.4 is `blocked`, so it is not edited; it is cancelled with its `blockedReason` kept, and 3.4 supersedes it. The unpushed docs commit `fcd04a749` is reference only.

### Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| 3.1 | agent | feat: let platform.read read the fleet-wide stats routes | none |
| 3.2 | shipwright | chore: adopt the platform.read fleet-stats widening | 3.1@released |
| 3.3 | specialists | chore: adopt the platform.read fleet-stats widening | 3.1@released |
| 3.4 | shipwright | docs: run the task store and metrics on a platform.read key | 3.2, 1.2, 2.3 |

```
[START]
  └─ 3.1 (agent)
        ├─ 3.2@released ── 3.4 (also needs 1.2, 2.3)
        └─ 3.3@released
```

Breaking change safety: 3.1 widens acceptance only (additive); 3.2/3.3 bump versions; 3.4 is docs. Safe to deploy standalone: yes for each.

HITL scan: no task requires human steps.

Not carried: per-service key issuance (later phase), as in pass 1.

## Pass 3 — 2026-12-09 — preview canary blocks the 3.2 bump (no new spec)

### Why this pass exists

Task 3.2 blocked with `ci_failure`: its bump PR moves the platform packages from 1.196.3 to 1.207.0, and the Preview Test canary (`preview/canary/agent-provisioning.canary.test.ts`) gets a 400 from `POST /agents`. The workflow runs the Canary and Browser e2e steps from the `trusted/` checkout of the base SHA, so edits to the canary on the PR branch never take effect. The task tried three canary commits, saw no change, and reverted them.

### Investigation findings

- Main's canary posts `{name, specialty, runtime}` with no `accountId`. The `1.204.0` bump made the account required at runtime; the PR already fixed `admin/e2e/agents-page.e2e.ts` and the integration tests for it.
- `CreateAgentBody` on main (1.196.3) already accepts an optional `accountId` and sets no `additionalProperties`, so sending `accountId: t.accountId` is compatible with both versions. `t.accountId` exists on main (from #6087).
- The 400 response body was never observed (the logging commits were not run from `trusted/`), so the cause is inferred, not confirmed. 4.1 adds body logging so a future failure names itself.

### Design

- 4.1 (shipwright, own branch off main): add `accountId: t.accountId` to the provisioning agent create, and throw with the response body on a non-200.
- 3.2 gains a plain dependency on 4.1 (`merged` suffices: the preview runs the base SHA's canary).

### Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| 4.1 | shipwright | test: pass accountId and log the response body in the agent-provisioning canary | none |
| 3.2 | shipwright | (existing, blocked) | 3.1@released, 4.1 |

Breaking change safety: test-only change, additive. Safe to deploy standalone: yes.

HITL scan: no task requires human steps.

Decision Log:
- Edge type for 3.2 on 4.1: plain, not `@released` — the canary runs from the base SHA, so merge is enough.
- Process note (canary-before-bump ordering in docs or dev-task): not added; raised and left out by the planner's call at approval time.

## Pass 4 — 2026-12-09 — dev-task records the PR when it opens it (no new spec)

### Why this pass exists

Task 3.2 blocked after its PR existed but with `pr: null`, so `/unblock` would infer `pending` instead of `pr_open`. `dev-task` writes `pr` only in Step 10, after the CI gate; a block or crash between PR creation (Step 9) and Step 10 leaves an open PR the task record does not know about.

### Investigation findings

- `references/dev-task/handoff.md` (Step 10) is the only place `pr` is set on a fresh PR; `push-and-ci.md` sets it only for the bundled "existing open PR" case, and the `ci_max_retries_exhausted` / `pr_creation_failed` block PATCHes carry no `pr`.
- Step 4's reality check (`worktree-recovery.md`) already recovers a crashed run from GitHub state (branch, open PR), so retries as `pending`/`in_progress` are covered. The gap is the `blocked` path, where `/unblock` reads the task's `pr`, not GitHub.
- `task-store/src/ready.ts` reads `dep.pr` only for `pr_open` dependencies, so setting `pr` earlier does not change dispatch.

### Design

- Step 9: right after the PR is created or reused, PATCH `{pr, prCreatedAt}` only; the status stays `in_progress` until Step 10 sets `pr_open` after the CI gate (the "never PATCH `pr_open` before the loop finishes" rule is unchanged).
- Step 9b: the `ci_max_retries_exhausted` block PATCH includes `pr`.
- Step 4's recovery PATCH keeps working unchanged.

### Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| 4.2 | shipwright | fix: record the PR on the task when dev-task opens it | none |

Breaking change safety: additive earlier write of an existing field. Safe to deploy standalone: yes.

HITL scan: no task requires human steps.

## Pass 5 — 2026-12-09 — preview stack has no active account (no new spec)

### Why this pass exists

With 4.1 merged, the 3.2 bump PR's Preview Test still fails: the canary now sends `accountId` and the response body shows `POST /agents` returning 403 `{"error":"This account is not active."}` on platform 1.213.0.

### Investigation findings

- The platform's agent create path (`checkAccountQuota` in the installed 1.196.x admin package) returns `account_inactive` when no `Account` row exists for the id or its `status` is not `active`.
- The preview stack names a single account, `default` (`scripts/preview-env.ts:56`, `charts/shipwright/examples/values-preview.yaml:111`), but nothing in the preview setup was found that creates an active `Account` row for it. Which of the two conditions applies on 1.213.0 is not confirmed; 4.3 starts by reading the row the stack actually has.
- `preview-env` scripts run from the `trusted/` base checkout, so a fix there lands via main and applies to the bump PR; chart changes are taken from the PR head.

### Design

- 4.3: make the preview stack create or activate an active `default` Account before the canary and e2e steps run, in `scripts/preview-env.ts` (trusted side), working with both the pinned and the bumped platform versions.
- 3.2 gains a plain dependency on 4.3.

### Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| 4.3 | shipwright | fix: seed an active default account in the preview stack | none |
| 3.2 | shipwright | (existing, blocked) | 3.1@released, 4.1, 4.3 |

Breaking change safety: preview-only seeding, additive. Safe to deploy standalone: yes.

HITL scan: no task requires human steps.

Decision Log:
- Seeding location: preview-env (trusted side) rather than the chart, because chart changes come from the PR head and a bump PR cannot rely on them.
