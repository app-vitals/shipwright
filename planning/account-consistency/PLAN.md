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
