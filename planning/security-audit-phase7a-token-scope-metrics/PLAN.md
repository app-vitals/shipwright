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
