# Account consistency — roadmap

Session slug: `account-consistency`. Home repo: `app-vitals/shipwright`; platform
tasks target `app-vitals/agent`.

This roadmap is the durable, high-level plan. It is **not** a task queue. Each phase
is planned later with `/shipwright:plan-session account-consistency`, using the
phase section below as the spec (describe the phase to plan-session, e.g. "plan
phase 2 of planning/account-consistency/ROADMAP.md"). Re-verify file and line
references against `main` when planning; they were taken from an audit and will drift.

## Goal

Every persisted resource belongs to an account, directly or through a parent. Every
admin surface and the metrics service filter by the accounts the viewer may see.
Account-level settings render one account at a time. There is no implicit fallback to
a default account anywhere.

## Decisions (already made — do not re-litigate)

- The account id `default` stays as a normal account. Nothing falls back to it implicitly.
- Local and self-host installs auto-create one account (id `default`) at bootstrap so
  the quickstart and the local image behave as before. Standalone task-store mode
  takes an explicit configured account instead of guessing one.
- Account membership is one account per email today, so only platform admins can see
  more than one account. Owners and members stay pinned to their account (no selector).
- Admin UI: Agents, Tasks, Sessions, PRs, Chat, Queue and Activity filter to the
  accounts the viewer can see; platform admins get an account selector.
- Account-level settings (system crons, templates, Slack config token, GitHub
  Enterprise apps) render one account at a time. There is no deployment-wide option:
  system crons are already non-null per account; templates, Slack token and GitHub
  apps move to per-account rows with **no inheritance** (an account with no row of
  its own configures its own).
- Metrics default to the union of accounts the caller can see, with an `?accountId=`
  filter and an All / single-account picker. An account outside the caller's allowed
  set is a 403, not an empty result.
- Dependencies on `app-vitals/agent` tasks use plain edges, not `@released`: recent
  tasks there carry no `releasedAt`, so a flagged edge could block forever. Consumers
  wait for the package bump manually.

## Phase 1 — scoping is correct and explicit (additive, safe to ship first)

Task-store hardening:
- `POST /prs/claim-next` and the other PR write paths treat the empty "no access"
  scope as falsy and apply no account filter (`accountId ? … : ""` in
  `claimNext`). Use `!== null` / explicit checks and reject an empty scope in the route.
- `GET /system-crons`, `last-trigger` and `triggers` are account-filtered but not
  repo-filtered for agent tokens.

Admin UI:
- A shared account-selector helper (resolve the selected account from the query,
  validated against the viewer's allowed accounts).
- System crons page renders one account at a time; run/toggle/edit POSTs carry the account.
- Account filter for admins on Tasks, PRs, Sessions, Agents, Chat, Queue and Activity.
- Members' Sessions list must carry `accountId` (the `repoOnly` visibility scope
  currently drops it, so a shared repo string can show another account's sessions).
- The session alert sweeper gives members account-wide alerts; it should follow the
  repo-only member rule.
- Session follow and alert state are keyed by slug only, so the same slug in two
  accounts collides (platform side: add an account to that state, nullable plus backfill).
- The agent verification card is unscoped for admins; scope it to the agent's account.
- Phase-methodology POST should require owner or admin, not any agent member.
- The per-agent queue page answers 404 for a missing agent and 403 for an
  inaccessible one, which leaks existence.

Preparation for phases 2 and 3:
- Inventory every admin-token caller (scripts, plugin scripts, the metrics service
  token, seeds) and make each pass an explicit account. This must land before phase 3
  turns the fallback into an error, and the inventory result feeds phase 3.
- Platform, additive: expose the caller's account id and role on the user record;
  add an `accountId` filter to the cron-run and chat-token stats endpoints and to the
  agent list.

## Phase 2 — metrics

Needs the phase 1 platform additions to be live and reuses the phase 1 selector pattern.
- Allowed-accounts resolver for the caller (today every authenticated caller gets
  scope `*`); `accountId` on every endpoint's query schema, validated; 403 outside the set.
- Thread the account through the provider and clients; filter agent and cron name
  lookups so names from other accounts do not leak.
- Cache keys carry the account scope (including the superset-read comparison and the
  placeholder scope constant); raise the small entry cap so per-account keys do not
  thrash it; test that an "all" result is never served to a single-account request.
- Define cross-account aggregation: sum counts, recompute ratios from the sums rather
  than averaging; confirm how per-repo views behave when a repo appears in two accounts.
- Two-account fixtures (today there is one account).
- Dashboard picker (All / single account) carried through all nine fetches, the
  readiness fetch (no range today) and the admin drill-down links.

## Phase 3 — remove the implicit default (breaking; plan last, deliberately)

Do **not** plan this phase until the pre-flight facts below are gathered.

Pre-flight (needs prod access; a human step):
- Count rows per model currently stamped `default`, and confirm no real account is
  literally named `default` with different intent.
- List agents whose account is still null.
- List the deployment-wide (null-account) template, Slack config token and GitHub
  Enterprise app rows.
- Take the admin-token caller inventory from phase 1.

Work:
- Admin-token writes with no resolvable account fail with 422 (PR claim and census,
  system-cron create, patrol findings, cron runs, coverage and readiness snapshots,
  session routes). No fallback in the account-scope helpers, the auth no-resolver
  mode, or the cron seed.
- Drop the `DEFAULT_ACCOUNT_ID` parameter defaults (about 15 task-store files),
  then the `@default("default")` schema defaults on the 11 account-scoped models
  (migration; existing rows stay valid), the admin copy of the default-account module
  and its parity test, and the metrics fixtures' hard-coded account.
- Local bootstrap auto-creates the `default` account; standalone task-store mode takes
  an explicit configured account.
- Platform: backfill null `Agent.accountId` to the `default` account, then make it
  required (add, migrate, then constrain; the constraint migration fails closed if
  any nulls remain).
- Platform: backfill null-account template, Slack token and GitHub app rows to the
  `default` account, drop the deployment-wide fallback and its guard, point the
  Helm template seed at the bootstrap account, then make `accountId` required with a
  per-account unique constraint. Accounts other than `default` start with nothing.
  Document this in the migration notes.
- Admin pages for templates, Slack token and GitHub apps drop the "deployment-wide" option.

## Task sketch (non-binding)

An earlier planning pass sketched 28 tasks across these phases (task-store
hardening, admin UI, metrics, default removal, platform additive, platform
per-account settings). Treat it as a hint about granularity only; replan each phase
against the code as it stands then.
