# Account consistency — phase 1: scoping is correct and explicit

Derived from `ROADMAP.md` (phase 1 and the decisions). Phases 2 and 3 are out of scope for this spec.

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

Preparation for phases 2 and 3 (platform, additive):
- Platform: expose the caller's account id and role on the user record;
  add an `accountId` filter to the cron-run and chat-token stats endpoints and to the
  agent list.

