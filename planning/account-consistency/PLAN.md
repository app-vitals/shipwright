# Plan — account-consistency

## Pass 1 — 2026-12-04 — specs 1

Phase 1 of `ROADMAP.md`: scoping is correct and explicit. Additive and safe to ship first. Phases 2 (metrics) and 3 (remove the implicit default) are planned in later passes.

### Design

**Business logic.** Account scope becomes explicit everywhere it is applied. The empty-string "no access" scope is no longer treated as unscoped in the PR and task write paths (explicit null/typeof checks; PR routes reject an empty scope). System-cron reads for agent tokens are limited to the token's repo scope. Session visibility for members requires account equality as well as repo match, and alert and follow state is keyed by account.

**Views.** A shared admin account selector (shipwright) drives System crons (one account at a time; first account by name when none selected), Tasks, PRs, Sessions and Queue and Activity (default all accounts for platform admins). Owners and members stay pinned to their account with no selector. The Agents and Chat pages live in the platform package, so they get their own selector there. Three small agent-page gaps are fixed in one task.

**APIs.** Task-store: scope checks and system-cron read filtering. Platform, additive only: optional accountId on follow state, user lookup (accountId and role), token stats and the agent list.

**DB.** One migration, in the platform repo: nullable accountId plus a new unique index on follow and alert state, backfilled from the user's single account membership. The old unique constraint stays; removing it is phase 3.

**Tests.** Unit for resolvers and visibility helpers, integration for services and migrations, smoke through `app.request()` for route contracts with two accounts.

### Tasks

| Task | Repo | Title | Depends on | Cx | Model |
|---|---|---|---|---|---|
| account-consistency-1.1 | shipwright | fix: empty no-access scope in PR and task writes | — | 3 | sonnet |
| account-consistency-1.2 | shipwright | fix: system-cron reads limited to agent repo scope | — | 3 | sonnet |
| account-consistency-2.1 | shipwright | feat: shared admin account selector | — | 4 | sonnet |
| account-consistency-2.2 | shipwright | feat: system crons for one account at a time | 2.1 | 3 | sonnet |
| account-consistency-2.3 | shipwright | feat: Tasks and PRs account filter for admins | 2.1 | 3 | sonnet |
| account-consistency-2.4 | shipwright | fix: Sessions list account scope | 2.1 | 3 | sonnet |
| account-consistency-2.5 | shipwright | feat: Queue and Activity account filter | 2.1 | 3 | sonnet |
| account-consistency-2.6 | shipwright | fix: session alerts and follows by account | 3.1 | 4 | sonnet |
| account-consistency-2.7 | shipwright | fix: three admin agent-page scoping gaps | — | 2 | haiku |
| account-consistency-3.1 | agent | feat: account on follow and alert state | — | 4 | sonnet |
| account-consistency-3.2 | agent | feat: account id and role on user lookup | — | 3 | sonnet |
| account-consistency-3.3 | agent | feat: account filter on token stats and agent list | — | 3 | sonnet |
| account-consistency-3.4 | agent | feat: Agents and Chat account filter for admins | — | 3 | sonnet |

### Dependency Map

```
[START]
  ├─ 1.1, 1.2, 2.7                      (no deps)
  ├─ 2.1 selector helper
  │     ├─ 2.2 system crons
  │     ├─ 2.3 tasks + PRs
  │     ├─ 2.4 sessions
  │     └─ 2.5 queue + activity
  ├─ 3.1 [agent] follow-state account
  │     └─ 2.6 alerts + follows (plain edge, see Decision Log)
  └─ 3.2, 3.3, 3.4 [agent]              (no deps; consumed in phase 2)
```

### Breaking Change Safety

All changes are additions or bug fixes. Safe to deploy standalone: yes for every task. Behaviour changes users could notice: PR routes answer 403 for a degraded agent that previously ran unscoped (1.1); agent tokens see fewer cron definitions and repos (1.2); members see fewer sessions and alerts (2.4, 2.6). These are the intended corrections. The platform follow-state change keeps the old unique key and method signatures, so shipwright and any other consumer keep working until phase 3 removes it (add, migrate in 2.6, remove later).

### Decision Log

- Dependency edge 2.6 to 3.1 is plain, not `@released`: recent tasks in the platform repo carry no `releasedAt`, so a flagged edge could block forever. 2.6 waits for the package bump manually.
- Agents and Chat pages are rendered by the platform package, so their filter is a platform task (3.4) with its own small selector; the shipwright selector (2.1) serves the shipwright pages. Consolidating the two is left for phase 3 cleanup.
- Settings pages that must show one account fall back to the first account by name when none is selected, never to an implicit default.
- System-cron reads for agent tokens omit selected-scope crons with no in-scope repo (404 by id) and show repoScope=all crons.
- Follow-state backfill uses the user's single account membership; users without one (platform admins) stay null until they follow again with an account.
- Admin-token caller inventory is not a task here (decision: discover in phase 3 planning).

## Pass 2 — 2026-12-04 — re-plan of 3.1 (scope split)

Task 3.1 blocked with `scope_mismatch`: it named the agent repo (schema + migration) but also asked for the follow-state service methods, which live in shipwright (`admin/src/coding/session-follow-service.ts`) on top of the released `@app-vitals/agent-admin` package. Pass 1 text above is unchanged; this pass supersedes its 3.1 and 2.6 rows.

### Design

Split along the repo boundary. Agent owns the table (`admin/prisma/schema/coding.prisma`): nullable `accountId` on `SessionFollow` and `SessionAlertState`, a new unique index on user email, account and slug, and a backfill from `User.accountId`. The old `[userEmail, sessionSlug]` key stays. Shipwright owns the service methods and consumes the release.

### Tasks

| Task | Repo | Title | Depends on | Cx | Model |
|---|---|---|---|---|---|
| account-consistency-3.1 | agent | feat: add nullable accountId and unique index to session follow and alert state | — | 4 | sonnet |
| account-consistency-3.5 | shipwright | feat: add optional account parameters to session follow-state service methods | 3.1@released | 3 | sonnet |
| account-consistency-2.6 | shipwright | fix: scope session alerts and follows by account and the member repo rule | 3.5 | 4 | sonnet |

```
3.1 [agent] schema + migration + backfill
  └─ 3.5 [shipwright] bump agent packages to latest release, add account-aware service methods   (3.1@released)
        └─ 2.6 sweeper + routes + Notifications use the account-aware methods
```

No other task in the session changes.

### Breaking Change Safety

Additions only. 3.1 keeps the old unique key; 3.5 adds optional parameters so every existing caller compiles and behaves unchanged. Safe to deploy standalone: yes for 3.1, 3.5 and 2.6. Removing the old key stays a phase 3 item.

### Decision Log

- Superseded Pass 1's plain 2.6 to 3.1 edge: agent tasks do reach `releasedAt` (142 in the store, including 3.2 to 3.4), so the gate is `3.1@released`, on 3.5 rather than 2.6.
- 3.5 does not name a package version. Other agent work can release first, so its first step is to bump the `@app-vitals/agent-*` pins to the latest released version, confirm it contains the 3.1 migration, then build on it.
- Moved the service-method acceptance criterion out of 3.1 into 3.5; 2.6 now depends on 3.5.

## Pass 3 — 2026-12-04 — migration-guard exemption for 3.1

3.1's PR (app-vitals/agent#446) passes everything except `shipwright consumer compat > migration-guard`. Shipwright's `admin/src/platform-migrations.unit.test.ts` rejects `UPDATE ... FROM` backfills and `DO $$` blocks in platform migrations unless the migration directory name is in `REVIEWED_REMOVALS`. The migration only adds a nullable column and unique indexes, then fills the new column; old shipwright code reads the existing key and is unaffected. Pass 2 text above is unchanged.

### Tasks

| Task | Repo | Title | Depends on | Cx | Model |
|---|---|---|---|---|---|
| account-consistency-3.6 | shipwright | test: exempt the session follow account migration from the additive guard | — | 1 | haiku |
| account-consistency-3.1 | agent | (Pass 2 row) | 3.6 | 4 | sonnet |

```
3.6 [shipwright] add 20261203000000_add_account_id_to_session_follow_and_alert_state to REVIEWED_REMOVALS
  └─ 3.1 [agent] PR #446 consumer-compat reruns green once 3.6 is on main
        └─ 3.5 → 2.6 (unchanged from Pass 2)
```

### Breaking Change Safety

3.6 only widens a test allowlist. Safe to deploy standalone: yes. The set matches by directory name, not hash, so a rename of the agent migration needs the entry updated.

### Decision Log

- Chose the reviewed exemption over moving the backfill out of the migration: the backfill is additive in effect and keeps 3.1's first acceptance criterion intact.
- 3.1 stays blocked until 3.6 merges, then is unblocked so patch reruns the PR's CI.

## Pass 4 — 2026-12-06 — phase 2 (metrics)

Phase 2 of `ROADMAP.md`: account scoping for the metrics service. Phase 1's platform additions (3.2 user lookup, 3.3 stats and agent-list account filter) are deployed. Passes 1-3 above are unchanged.

### Design

**Business logic.** Today every authenticated `/metrics/*` caller gets scope `*`, so any signed-in owner or member sees every account. A resolver derives the allowed accounts from the caller, matching the admin pages (`account-selector.ts`): bearer tokens (API keys, dashboard token, dev-auth) get all accounts; session users are looked up for role and account — a platform admin gets all, an owner or member is pinned to their own account, and a failed lookup or missing account is 403, never all. `?accountId=` narrows to one account; unknown is 400, outside the set 403. The account threads through the provider into task-store reads (`?accountId=`), platform stats and the agent and cron-name lookups. Cache keys carry the account scope, including the `isSupersetRead` comparison and the placeholder scope constant, so a cached "all" read can never narrow to serve a single-account request; the small `CoalescingCache.MAX_ENTRIES` cap (16) is raised so per-account keys do not thrash it. In "all", counts are summed and ratios recomputed from the sums; a repo in two accounts merges into one row (filter to one account for account-specific numbers).

**Views.** The dashboard gets an All / single-account picker for platform admins, carried through the nine metric fetches, the readiness fetch and the admin drill-down links. Pinned users see no picker.

**APIs.** Additive: optional `accountId` on every `/metrics/*` query schema; `accountId` echoed in response meta. `/public/*` unchanged.

**DB.** None.

**Tests.** Unit for the resolver and cache keys (including that an "all" entry is never served to a single-account request, and the raised entry cap); integration for provider scoping; smoke through `app.request()` with two accounts (pinned, admin, bearer); Playwright for the picker.

### Tasks

| Task | Repo | Title | Depends on | Cx | Model |
|---|---|---|---|---|---|
| account-consistency-4.1 | shipwright | feat: resolve allowed accounts for metrics callers | — | 4 | sonnet |
| account-consistency-4.2 | shipwright | feat: scope metrics cache keys by account (superset read, placeholder scope, raise entry cap) | — | 3 | sonnet |
| account-consistency-4.3 | shipwright | feat: thread the account through the metrics provider and clients | 4.1, 4.2 | 4 | sonnet |
| account-consistency-4.4 | shipwright | test: add two-account fixtures and cross-account aggregation coverage | 4.3 | 3 | sonnet |
| account-consistency-4.5 | shipwright | feat: add an All / single-account picker to the metrics dashboard | 4.3 | 4 | sonnet |
| account-consistency-4.6 | shipwright | docs: document metrics account scoping | 4.5 | 1 | haiku |

### Dependency Map

```
[START]
  ├─ 4.1 resolver + accountId param
  ├─ 4.2 account cache keys
  │     └─ 4.3 thread account (needs 4.1, 4.2)
  │           ├─ 4.4 two-account fixtures + tests
  │           └─ 4.5 dashboard picker
  │                 └─ 4.6 docs
```

### Breaking Change Safety

Additions only, plus one intended narrowing: after 4.3, owners and members who see fleet-wide numbers today see only their own account's. 4.1 alone validates and echoes the account but filters nothing, so it is no worse than today; 4.2 is inert until 4.3 uses it. Safe to deploy standalone: yes for every task.

### Decision Log

- Allowed accounts come from the user (role and account via the 3.2 lookup), matching the other admin pages; bearer service tokens have no user and keep all accounts.
- A failed user lookup or a user with no account is 403, not all accounts.
- Repos appearing in two accounts merge in "All" (Dan); filter to one account for account-specific metrics.
- Dependencies on the platform repo are already live, so no cross-repo edges (and no `@released` gates) are needed.
- Admin-token caller inventory stays a phase 3 planning item.

## Pass 5 — 2026-12-07 — phase 3 (remove the implicit default)

Phase 3 of `ROADMAP.md`: nothing falls back to the `default` account any more. Passes 1-4 above are unchanged.

### Design

**Business logic.** Today a missing account silently becomes `default`: admin-token writes (`?accountId || DEFAULT_ACCOUNT_ID` in the readiness, patrol-finding, cron-run and coverage routes; `resolveWriteAccountId`, `resolveCreateAccountId`, `resolveSessionAccountId`), unassigned agent tokens in `auth.ts`, the system-cron seed, and about 15 `DEFAULT_ACCOUNT_ID` parameter defaults. After this phase a write with no resolvable account is a 422, an agent token with no account has no access, and nothing defaults. `default` stays a normal account, created at bootstrap on local and self-host installs; standalone task-store mode takes an explicit configured account. On the platform, null-account agents, templates, Slack config tokens and GitHub Enterprise apps are backfilled to `default`, then the columns become required with per-account unique indexes and the deployment-wide fallback and its guard are removed.

**Views.** The templates, Slack token and GitHub Apps admin pages drop the "deployment-wide" option.

**APIs.** Admin-token writes without an account change from 200 to 422 (breaking, deliberate). Every admin-token caller is moved to an explicit account first.

**DB.** Two migrations in the platform repo (a required `Agent.accountId`; required template, Slack and GitHub App `accountId` with per-account uniques), both gated on a HITL backfill and failing closed on any remaining null. One migration in the task-store (drop `@default("default")` on the 11 account-scoped models; existing rows stay valid).

**Tests.** Unit for the 422 and no-access paths, integration for the migrations (fail closed on nulls) and the bootstrap, smoke through `app.request()` for admin-token writes with and without an account.

### Tasks

| Task | Repo | Title | Depends on | Cx | Model | HITL |
|---|---|---|---|---|---|---|
| account-consistency-5.1 | shipwright | feat: pass an explicit account from repo and plugin scripts | — | 3 | sonnet | |
| account-consistency-5.2 | shipwright | feat: pass an explicit account from the metrics token, provisioning client, e2e harness and seeds | — | 3 | sonnet | |
| account-consistency-5.3 | shipwright | feat: create the default account at local bootstrap and take an explicit account in standalone task-store mode | — | 4 | sonnet | |
| account-consistency-6.1 | agent | chore: pre-flight and backfill null-account agents, templates, Slack tokens and GitHub Apps to default | — | 3 | sonnet | ⚠ HITL |
| account-consistency-6.2 | agent | feat: make Agent.accountId required | 6.1 | 4 | sonnet | |
| account-consistency-6.3 | agent | feat: require accountId on templates, Slack tokens and GitHub Apps, drop the deployment-wide fallback and point the Helm template seed at the bootstrap account | 6.1 | 5 | opus | |
| account-consistency-6.4 | agent | feat: drop the deployment-wide option from the templates, Slack and GitHub Apps admin pages | 6.3 | 3 | sonnet | |
| account-consistency-6.5 | agent | fix: give the GitHub installation crawler an explicit account key | 6.3 | 2 | haiku | |
| account-consistency-7.1 | shipwright | feat: refuse admin-token writes with no resolvable account and unassigned agent tokens, including the system-cron seed, the account-scope.ts fallbacks and the no-resolver agent-token branch in auth.ts | 5.1, 5.2, 5.3, 6.2 | 5 | opus | |
| account-consistency-7.2 | shipwright | refactor: drop the DEFAULT_ACCOUNT_ID parameter defaults, the admin copy and its parity test (task-store-constants-parity.unit.test.ts) and the metrics fixtures' hard-coded account | 7.1 | 3 | sonnet | |
| account-consistency-7.3 | shipwright | feat: drop the default account schema defaults on the account-scoped models | 7.2 | 5 | opus | |
| account-consistency-7.4 | shipwright | docs: document the default-account removal and its migration notes | 7.3 | 1 | haiku | |

### Dependency Map

```
[START]
  ├─ 5.1 scripts, 5.2 metrics/provisioning/e2e, 5.3 bootstrap  (no deps)
  ├─ 6.1 [agent] HITL pre-flight + backfill  (no deps)
  │     ├─ 6.2 Agent.accountId required
  │     └─ 6.3 template/Slack/GitHub App required
  │           ├─ 6.4 admin pages
  │           └─ 6.5 crawler key
  └─ 7.1 hard cut (needs 5.1, 5.2, 5.3, 6.2)
        └─ 7.2 drop parameter defaults
              └─ 7.3 drop schema defaults
                    └─ 7.4 docs
```

### Breaking Change Safety

- 5.x are additions (explicit accounts, bootstrap). Safe to deploy standalone: yes.
- 6.1 changes data only. 6.2 and 6.3 add constraints and so depend on the backfill, and fail closed if any null remains. 6.4 and 6.5 follow 6.3. Safe standalone once 6.1 has run.
- 7.1 is the breaking change: admin-token callers without an account get 422, and agents without an account lose access. It lands only after every caller found in this pass (5.1, 5.2, 5.3) and the platform account requirement (6.2) are out; any caller missed is an expected 422, the signal that it needs an account.
- 7.2 removes parameter defaults, and 7.3 removes the schema defaults (existing rows stay valid). Each is safe once the one before it is deployed.

### Decision Log

- Cut directly, no warn-first stage (Dan): a missed caller shows up as a 422 in prod.
- The pre-flight and backfill are one HITL task (Dan); the constraint migrations depend on it and fail closed on any null.
- Edges into the platform repo are plain, not `@released`: recent tasks there carry no `releasedAt`, so a flagged edge could block forever. 7.1 waits for the platform release and package bump manually.
- Admin-token caller inventory was done during this pass from the code (scripts, plugin scripts, metrics, provisioning client, e2e harness, seeds), not queued as an investigation.
- Roadmap said "about 15" parameter-default files; the code has fewer in task-store today, 7.2 removes whatever remains.
- 5.1 was narrowed after dev-task blocked it (`requirements_not_met`): of the 17 scripts first listed, only cron-run-recorder, agent-readiness-scorer, coverage-summary and the leak-scan patrol write to the store with an admin token. The seed scripts write Postgres directly, hitl writes to the platform admin service, open-docs-pr and check-helpers PATCH by id, and the rest only read. Those need no change; that closes the admin-token caller inventory for scripts. 7.1's tests should confirm by-id PATCHes still work with an admin token.
- Remaining fallbacks have owners: 7.1 removes the system-cron seed (`system-cron-service.ts:481`) the `account-scope.ts` fallbacks (lines 47, 75, 99, 101) and the no-resolver branch in `task-store/src/auth.ts:182` (sets `DEFAULT_ACCOUNT_ID` for every agent token; distinct from the unassigned-token fallback at `auth.ts:170`) as 422/no-access, since they are not parameter defaults and 7.2 would not reach them. The seed takes the account from the bootstrap (5.3) or the caller, and the `auth.ts` no-resolver branch reads it from the standalone config added in 5.3. 6.3 repoints the Helm template seed at the bootstrap account; 7.2 removes the metrics fixtures' hard-coded account and the admin copy's parity test together with the constant.

## Pass 6 — 2026-12-09 — downstream consumer tasks for the breaking-change gate

The breaking-change gate fails agent#618 (6.2), agent#617 (6.3) and agent#646
(`security-audit-phase8-audit-trail-3.2`) with "2 downstream task(s) missing". Each PR was
assessed against what the consumer repos actually import.

### Design

- 6.2 (`Agent.accountId` NOT NULL) and 6.3 (per-account templates, Slack tokens and GitHub Apps,
  no deployment-wide fallback) are real breaks: both consumers import the changed admin modules
  and the Prisma client.
- 3.2 removes `AUDIT_BASELINE_*` and the sweep `baseline` option. No consumer imports them, but
  `admin/package.json` exports `./*` so every `admin/src` file is public surface. The gate is
  correct and is not patched; the removal is paired like the others.
- One consumer task per downstream repo, depending on all three tasks `@released`. The repo and
  branch of each come from the conductor's consumer lookup.

### Tasks

| Task | Repo | Depends on |
|---|---|---|
| account-consistency-8.1 | app-vitals/specialists | 6.2@released, 6.3@released, security-audit-phase8-audit-trail-3.2@released |
| account-consistency-8.2 | app-vitals/shipwright | 6.2@released, 6.3@released, security-audit-phase8-audit-trail-3.2@released |

Safe to deploy standalone: yes (adopt a release and adapt; adds no contract change).

### Decision Log

- Gate patch for 3.2: defaulted to no patch. The `./*` export makes every admin/src file public and
  consumers import internal subpaths, so excluding internals would hide future breaks.
- One task per repo covering all three PRs: defaulted to one, because a single release carries
  all three and the gate accepts any task depending on each linked task `@released`.

### Pass 6 addendum — 6.2 absorbs removal of agent unassign

Rebasing agent#618 (6.2) onto main hit the admin "Unassign agent" action (added 2026-10-08, before
this plan), which sets `Agent.accountId` to null and cannot coexist with a required account. The plan
and 6.2's scope did not mention it. Decision (Dan): remove the action, its audit action
(`account.agent.unassign`) and its tests as part of 6.2. Assign (reassign) stays and covers moving
an agent between accounts.
